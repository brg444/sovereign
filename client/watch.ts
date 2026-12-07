import { ArkAddress, RestIndexerProvider, Transaction, type ContractEvent } from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import { DUST_SATS } from "../protocol/constants.ts";
import { isOptionCloseTx, optionSettlePriceCents } from "../protocol/cospend.ts";
import { bytesToHex } from "../protocol/hex.ts";
import { classifyIntent, psbtView, type IntentPhase, type TxOutput } from "../protocol/intent-state.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";
import type { ChainUpdate, WatchRow } from "./types.ts";

const TXID = /^[0-9a-f]{64}$/;

export type VaultChainCoin = {
  txid?: string;
  value: number | bigint;
  isSpent?: boolean;
  isUnrolled?: boolean;
  spentBy?: string;
  arkTxId?: string;
  settledBy?: string;
};

export type VaultChain = {
  getVtxos(opts: { scripts: string[]; spendableOnly?: boolean; spentOnly?: boolean }): Promise<{ vtxos?: VaultChainCoin[] }>;
  getVirtualTxs(txids: string[]): Promise<{ txs?: string[] }>;
};

export function pkScriptOf(address: string): string {
  return bytesToHex(ArkAddress.decode(address).pkScript);
}

function settlementTxid(coin: { arkTxId?: string; spentBy?: string }): string {
  for (const raw of [coin.arkTxId, coin.spentBy]) {
    const id = (raw ?? "").trim().toLowerCase();
    if (TXID.test(id)) return id;
  }
  return "";
}

/** Raised when a vault was spent but no spend can be read yet: keep what the client already knows. */
export class VaultUnresolved extends Error {}

export type ReadVaultOptions = {
  premium?: bigint;
  holderPkScript?: string;
  writerPkScript?: string;
  chain?: VaultChain;
};

export type ReadSettlementOptions = ReadVaultOptions & {
  vaultScript?: string;
  collateral?: bigint;
};

function sumOutputsTo(outputs: TxOutput[], script: string): bigint {
  const target = script.toLowerCase();
  if (!target) return 0n;
  return outputs.reduce((sum, out) => (out.script.toLowerCase() === target ? sum + out.amount : sum), 0n);
}

/** Extract input 0's prevout txid from a fill virtual tx PSBT (used to backfill fundingTxid for recovered positions). */
export function fillFundingTxidFromPsbt(rawPsbtBase64: string): string {
  try {
    const tx = Transaction.fromPSBT(base64.decode(rawPsbtBase64));
    if (tx.inputsLength < 1) return "";
    const input0 = tx.getInput(0);
    if (!input0?.txid || input0.txid.length !== 32) return "";
    const id = bytesToHex(input0.txid).toLowerCase();
    return TXID.test(id) ? id : "";
  } catch {
    return "";
  }
}

/**
 * The vault coin's state, and the settlement that spent it. A live coin counts
 * only if it holds the collateral. A spent coin is read through its spending
 * transaction: a spend that pays the vault script again (or a round renewal) is
 * skipped; one carrying a fixing is the settlement; one paying the OptionVault
 * refund outputs is the refund. Checkpoints, forfeits, and unreadable spends
 * raise VaultUnresolved rather than guessing.
 */
export async function readVault(
  vaultAddress: string,
  userPkScript: string,
  collateral: bigint,
  opts: ReadVaultOptions & { chain: VaultChain },
): Promise<Pick<ChainUpdate, "vault" | "closed" | "unrolled" | "settleTxid" | "received" | "fixCents" | "vaultTxid"> & { fillTxid: string }> {
  const chain = opts.chain;
  const script = pkScriptOf(vaultAddress);
  const [live, spent] = await Promise.all([
    chain.getVtxos({ scripts: [script], spendableOnly: true }),
    chain.getVtxos({ scripts: [script], spentOnly: true }),
  ]);
  const liveCoins = (live.vtxos ?? []).filter((coin) => !coin.isSpent && !coin.spentBy && BigInt(coin.value) >= collateral);
  if (liveCoins.length) {
    const unrolled = liveCoins.some((coin) => Boolean(coin.isUnrolled));
    const coinTxid = (liveCoins[0]!.txid || "").toLowerCase();
    return { vault: "live", unrolled, settleTxid: "", received: "", fixCents: "", vaultTxid: coinTxid, fillTxid: coinTxid };
  }
  const spentCoins = (spent.vtxos ?? []).filter((coin) => BigInt(coin.value) >= collateral);
  let unread = false;
  let roundSpent = false;
  let refund: { id: string; received: bigint; coinTxid: string } | null = null;
  for (const coin of spentCoins) {
    const isRoundSpend = Boolean(coin.settledBy) && !coin.arkTxId;
    const id = settlementTxid(coin);
    if (!id) {
      if (coin.settledBy) roundSpent = true;
      else unread = true;
      continue;
    }
    const kept = await readSettlement(id, userPkScript, {
      vaultScript: script,
      collateral,
      premium: opts.premium,
      holderPkScript: opts.holderPkScript,
      writerPkScript: opts.writerPkScript,
      chain,
    });
    if (!kept) {
      if (isRoundSpend) roundSpent = true;
      else unread = true;
      continue;
    }
    if (kept.renews) continue;
    const coinTxid = (coin.txid || "").toLowerCase();
    if (kept.cents !== null) {
      return {
        vault: "spent",
        closed: false,
        unrolled: false,
        settleTxid: id,
        received: kept.received.toString(),
        fixCents: kept.cents.toString(),
        vaultTxid: coinTxid,
        fillTxid: coinTxid,
      };
    }
    if (kept.isClose) {
      return {
        vault: "spent",
        closed: true,
        unrolled: false,
        settleTxid: id,
        received: kept.received.toString(),
        fixCents: "",
        vaultTxid: coinTxid,
        fillTxid: coinTxid,
      };
    }
    if (kept.isRefund) {
      refund ??= { id, received: kept.received, coinTxid };
      continue;
    }
    if (isRoundSpend) roundSpent = true;
    else unread = true;
  }
  if (unread) throw new VaultUnresolved("vault spend not readable yet");
  if (refund) {
    return {
      vault: "spent",
      unrolled: false,
      settleTxid: refund.id,
      received: refund.received.toString(),
      fixCents: "",
      vaultTxid: refund.coinTxid,
      fillTxid: refund.coinTxid,
    };
  }
  if (roundSpent) throw new VaultUnresolved("vault renewal not indexed yet");
  return { vault: "none", unrolled: false, settleTxid: "", received: "", fixCents: "", vaultTxid: "", fillTxid: "" };
}

/** Sats a settlement, cooperative close, or refund paid the client, the fixing in its witness, and its classification. */
export async function readSettlement(
  txid: string,
  userPkScript: string,
  opts: ReadSettlementOptions & { chain: VaultChain },
): Promise<{ received: bigint; cents: bigint | null; renews: boolean; isRefund: boolean; isClose: boolean } | null> {
  try {
    const page = await opts.chain.getVirtualTxs([txid]);
    const raw = virtualTxsById(page.txs ?? []).get(txid.toLowerCase());
    if (!raw) return null;
    const outputs = psbtView(raw).outputs;
    const received = sumOutputsTo(outputs, userPkScript);
    const vaultScript = opts.vaultScript?.toLowerCase() ?? "";
    const renews = Boolean(vaultScript) && outputs.some((out) => out.script.toLowerCase() === vaultScript);
    let cents: bigint | null = null;
    let isClose = false;
    try {
      const tx = Transaction.fromPSBT(base64.decode(raw));
      cents = optionSettlePriceCents(tx);
      if (cents === null && !renews) isClose = isOptionCloseTx(tx);
    } catch {
      cents = null;
      isClose = false;
    }
    const holderScript = opts.holderPkScript?.toLowerCase() ?? "";
    const writerScript = opts.writerPkScript?.toLowerCase() ?? "";
    const premium = opts.premium ?? 0n;
    const collateral = opts.collateral ?? 0n;
    const isRefund = !isClose && (holderScript && writerScript && premium > 0n
      ? sumOutputsTo(outputs, holderScript) >= premium
        && (collateral - premium <= DUST_SATS || sumOutputsTo(outputs, writerScript) >= collateral - premium)
      : received > 0n);
    return { received, cents, renews, isRefund, isClose };
  } catch {
    return null;
  }
}

export type Watcher = {
  indexer: RestIndexerProvider;
  addressBalance(address: string): Promise<bigint>;
  readPosition(row: WatchRow, now?: number): Promise<ChainUpdate>;
  readVault(
    vaultAddress: string,
    userPkScript: string,
    collateral: bigint,
    opts?: ReadVaultOptions,
  ): Promise<Pick<ChainUpdate, "vault" | "closed" | "unrolled" | "settleTxid" | "received" | "fixCents" | "vaultTxid"> & { fillTxid: string }>;
  readSettlement(
    txid: string,
    userPkScript: string,
    opts?: ReadSettlementOptions,
  ): Promise<{ received: bigint; cents: bigint | null; renews: boolean; isRefund: boolean; isClose: boolean } | null>;
  watchRows(rows: WatchRow[], onUpdate: (row: WatchRow, update: ChainUpdate) => void, signal: AbortSignal): Promise<void>;
  refreshRows(rows: WatchRow[], onUpdate: (row: WatchRow, update: ChainUpdate) => void): Promise<void>;
  dispose(): void;
};

export function createWatcher(opts: {
  arkUrl: string;
  indexer?: RestIndexerProvider;
  onContractEvent: (cb: (event: ContractEvent) => void) => Promise<() => void>;
}): Watcher {
  const indexer = opts.indexer ?? new RestIndexerProvider(opts.arkUrl);
  let generation = 0;
  let hooking: Promise<void> | null = null;
  let unhook: (() => void) | null = null;
  let owners = new Map<string, WatchRow[]>();
  let listener: ((row: WatchRow, update: ChainUpdate) => void) | null = null;

  async function spendsOf(ids: string[]): Promise<Record<string, TxOutput[]>> {
    const spends: Record<string, TxOutput[]> = {};
    if (!ids.length) return spends;
    const page = await indexer.getVirtualTxs(ids);
    const byId = virtualTxsById(page.txs ?? []);
    for (const id of ids) {
      const raw = byId.get(id.toLowerCase());
      if (!raw) continue;
      try {
        spends[id] = psbtView(raw).outputs;
      } catch {
        // Checkpoint ids are not payouts.
      }
    }
    return spends;
  }

  async function backfillFundingTxid(fillTxid: string): Promise<string> {
    if (!fillTxid || !TXID.test(fillTxid.toLowerCase())) return "";
    try {
      const page = await indexer.getVirtualTxs([fillTxid]);
      const raw = virtualTxsById(page.txs ?? []).get(fillTxid.toLowerCase());
      return raw ? fillFundingTxidFromPsbt(raw) : "";
    } catch {
      return "";
    }
  }

  async function readPosition(row: WatchRow, now = Math.floor(Date.now() / 1000)): Promise<ChainUpdate> {
    let phase: IntentPhase = "filled";
    let refundable = false;
    let fundingTxid = "";
    let closeTxid = "";
    if (row.intentAddress) {
      const intentScript = pkScriptOf(row.intentAddress).toLowerCase();
      const page = await indexer.getVtxos({ scripts: [intentScript] });
      const coins = (page.vtxos ?? []).map((coin) => ({
        value: BigInt(coin.value),
        spent: Boolean(coin.isSpent || coin.spentBy),
        spentBy: coin.arkTxId || coin.spentBy || "",
        txid: coin.txid || "",
      }));
      const ids = [...new Set(coins.flatMap((coin) => (coin.spent && coin.spentBy ? [coin.spentBy] : [])))];
      const seen = classifyIntent({
        coins,
        spends: await spendsOf(ids),
        collateral: row.collateral,
        premium: row.intentPremium ?? row.premium,
        writerScript: row.userPkScript,
        now,
        deadline: row.deadline,
        side: row.side,
        vaultScript: pkScriptOf(row.vaultAddress),
      });
      phase = seen.phase;
      refundable = seen.refundable;
      fundingTxid = seen.fundingTxid;
      closeTxid = seen.closeTxid;
    }
    if (phase !== "filled") {
      return {
        phase,
        refundable,
        fundingTxid,
        closeTxid,
        fillTxid: "",
        refundTxid: phase === "refunded" ? closeTxid : "",
        vaultTxid: "",
        vault: "none",
        unrolled: false,
        settleTxid: "",
        received: "",
        fixCents: "",
      };
    }
    const vault = await readVault(row.vaultAddress, row.userPkScript, row.collateral, {
      premium: row.premium,
      holderPkScript: row.holderPkScript,
      writerPkScript: row.writerPkScript,
      chain: indexer,
    });
    if (row.intentAddress && vault.vault === "none") {
      return {
        phase: "funded",
        refundable: false,
        fundingTxid,
        closeTxid: "",
        fillTxid: "",
        refundTxid: "",
        vaultTxid: "",
        vault: "none",
        unrolled: false,
        settleTxid: "",
        received: "",
        fixCents: "",
      };
    }
    const fillTxid = closeTxid || row.fillTxid || vault.vaultTxid;
    if (!fundingTxid && !row.intentAddress && fillTxid) {
      fundingTxid = await backfillFundingTxid(fillTxid);
    }
    return {
      phase,
      refundable,
      fundingTxid,
      closeTxid: fillTxid,
      fillTxid,
      refundTxid: "",
      vaultTxid: vault.vaultTxid,
      vault: vault.vault,
      ...(vault.closed ? { closed: true } : {}),
      unrolled: vault.unrolled,
      settleTxid: vault.settleTxid,
      received: vault.received,
      fixCents: vault.fixCents,
    };
  }

  async function publish(rows: WatchRow[], gen: number) {
    await Promise.all(
      rows.map(async (row) => {
        if (gen !== generation) return;
        try {
          const update = await readPosition(row);
          if (gen === generation) listener?.(row, update);
        } catch {
          // The subscription retries; this row stays as it was.
        }
      }),
    );
  }

  function hook(): Promise<void> {
    if (!hooking) {
      hooking = opts
        .onContractEvent((event) => {
          if (event.type !== "vtxo_received" && event.type !== "vtxo_spent") return;
          const rows = owners.get(event.contractScript);
          if (rows?.length) void publish(rows, generation);
        })
        .then((stop) => {
          unhook = stop;
        });
      hooking.catch(() => {
        hooking = null;
      });
    }
    return hooking;
  }

  return {
    indexer,
    async addressBalance(address: string): Promise<bigint> {
      const page = await indexer.getVtxos({ scripts: [pkScriptOf(address)], spendableOnly: true });
      return (page.vtxos ?? []).reduce((sum, coin) => (coin.isSpent || coin.spentBy ? sum : sum + BigInt(coin.value)), 0n);
    },
    readPosition,
    readVault(vaultAddress, userPkScript, collateral, vaultOpts = {}) {
      return readVault(vaultAddress, userPkScript, collateral, { ...vaultOpts, chain: vaultOpts.chain ?? indexer });
    },
    readSettlement(txid, userPkScript, settleOpts = {}) {
      return readSettlement(txid, userPkScript, { ...settleOpts, chain: settleOpts.chain ?? indexer });
    },
    async watchRows(rows, onUpdate, signal) {
      if (!rows.length || signal.aborted) return;
      const gen = ++generation;
      listener = onUpdate;
      owners = new Map();
      const own = (script: string, row: WatchRow) => owners.set(script, [...(owners.get(script) ?? []), row]);
      for (const row of rows) if (row.intentAddress) own(pkScriptOf(row.intentAddress), row);
      await hook();
      if (gen !== generation || signal.aborted) return;
      for (const row of rows) {
        if (!row.register) continue;
        try {
          const script = await row.register();
          if (gen !== generation || signal.aborted) return;
          if (script && !owners.get(script)?.includes(row)) own(script, row);
        } catch {
          // Read anyway below.
        }
      }
      await publish(rows, gen);
    },
    async refreshRows(rows, onUpdate) {
      await Promise.all(
        rows.map(async (row) => {
          try {
            onUpdate(row, await readPosition(row));
          } catch {
            // Keep what we know.
          }
        }),
      );
    },
    dispose() {
      generation += 1;
      listener = null;
      owners.clear();
      if (unhook) {
        try {
          unhook();
        } catch {
          // ignore
        }
        unhook = null;
      }
      hooking = null;
    },
  };
}
