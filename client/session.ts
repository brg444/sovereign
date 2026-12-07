import {
  ArkAddress,
  BIP21,
  arkade,
  ContractManager,
  DelegateVtxo,
  ExecutorContractHandler,
  IndexedDBContractRepository,
  IndexedDBWalletRepository,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
  SingleKey,
  type ContractEvent,
} from "@arkade-os/sdk";

import {
  DEFAULT_RELAYS,
  DUST_SATS,
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  type OptionSide,
} from "../protocol/constants.ts";
import { bindBatchIntent, type BoundBatchIntent } from "../protocol/batch.ts";
import {
  cancelBatchIntentDelegation,
  cancelBatchIntentTemplate,
  cancelIntentDelegation,
  cancelIntentTemplate,
  Executor,
  reboardVaultDelegation,
  reboardVaultTemplate,
  reboardVaultTemplateName,
} from "../protocol/executor.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import { networkByName, networkProfile, type NetworkProfile } from "../protocol/network.ts";
import { assertServerExit, bindContracts, directPayoutKey, parseXOnlyPubkey, payoutVtxo, type Terms } from "../protocol/option-contracts.ts";
import {
  BATCH_OPTION_INTENT_ARTIFACT,
  batchIntentProgram,
  intentProgram,
  OPTION_INTENT_ARTIFACT,
  optionVaultArtifactFor,
  optionVaultProgram,
} from "../protocol/option-programs.ts";
import { fetchOracleFixing } from "../settle/option-oracle.ts";
import { reboardOptionVault, refundOptionQuote, settleOptionQuote, type RefundOutcome } from "../settle/option-vault.ts";
import type {
  FundRequest,
  PositionDelegations,
  ResolvedSovereignConfig,
  SettleVaultOutcome,
  SignerBinding,
  SignerScriptOptions,
  SovereignClientConfig,
  StoredTerms,
  UserBinding,
} from "./types.ts";

const HEX64 = /^[0-9a-f]{64}$/;

function cleanHex64(value: string | null | undefined): string | null {
  const clean = value?.trim().toLowerCase() ?? "";
  return HEX64.test(clean) ? clean : null;
}

export function resolveClientConfig(input: SovereignClientConfig): ResolvedSovereignConfig {
  const profile = networkProfile(input.network);
  const desks = (input.desks ?? []).flatMap((desk) => {
    const pubkey = cleanHex64(desk.pubkey);
    return pubkey ? [{ name: desk.name?.trim() || pubkey.slice(0, 8), pubkey }] : [];
  });
  const oraclePubkey = cleanHex64(input.oraclePubkey);
  let backupPubkey = cleanHex64(input.backupPubkey);
  if (backupPubkey && (backupPubkey === oraclePubkey || desks.some((d) => d.pubkey === backupPubkey))) {
    backupPubkey = null;
  }
  const relays = input.relays?.map((r) => r.trim()).filter(Boolean);
  return {
    profile,
    desks,
    oraclePubkey,
    backupPubkey,
    relays: relays?.length ? relays : [...DEFAULT_RELAYS],
    arkUrl: input.arkUrl?.trim() || profile.arkUrl,
    emulatorUrl: input.emulatorUrl?.trim() || profile.emulatorUrl,
    executorUrl: input.executorUrl !== undefined ? input.executorUrl.trim() : profile.executorUrl,
    oracleFixingUrl: input.oracleFixingUrl?.trim() || "",
    apiUrl: (input.apiUrl?.trim() || "").replace(/\/+$/, ""),
    transport: input.transport ?? "nostr",
    storageMode: input.storageMode ?? "indexeddb",
  };
}

/** What the client sends to open the position: collateral on side 0, premium on side 1. */
export function clientLocks(p: { side: OptionSide; collateral: bigint | string; premium: bigint | string }): bigint {
  return BigInt(p.side === 0 ? p.collateral : p.premium);
}

export function paymentUri(address: string, sats: bigint): string {
  return BIP21.create({ ark: address, amount: Number(sats) / 1e8 });
}

function evenCompressed(xOnlyKey: Uint8Array): Uint8Array {
  const out = new Uint8Array(33);
  out[0] = 0x02;
  out.set(xOnlyKey, 1);
  return out;
}

function matchSignerScript(
  decoded: ArkAddress,
  candidate: Uint8Array,
  serverKey: Uint8Array,
  exit: bigint,
  opts?: SignerScriptOptions,
): "default" | "delegate" | "executor" | null {
  const target = bytesToHex(decoded.pkScript);
  const delays = opts?.exitDelays?.length ? [exit, ...opts.exitDelays.filter((d) => d !== exit)] : [exit];
  for (const delay of delays) {
    if (bytesToHex(payoutVtxo(candidate, serverKey, delay).pkScript) === target) return "default";
  }
  if (opts?.delegateKeys?.length) {
    const srv = xOnly(serverKey);
    for (const delegateKey of opts.delegateKeys) {
      for (const delay of delays) {
        const script = new DelegateVtxo.Script({
          pubKey: candidate,
          serverPubKey: srv,
          delegatePubKey: xOnly(delegateKey),
          csvTimelock: { type: "seconds", value: delay },
        });
        if (bytesToHex(script.pkScript) === target) return "delegate";
      }
    }
  }
  if (opts?.executorTemplates?.length) {
    const owner = evenCompressed(candidate);
    for (const tpl of opts.executorTemplates) {
      try {
        const serialized = ExecutorContractHandler.serializeParams({
          template: "renewal",
          owner,
          exitDelay: tpl.exitDelay,
          renewalWindow: tpl.renewalWindow,
          maxFee: tpl.maxFee,
          cosignerPubKey: tpl.cosignerPubKey,
          serverPubKey: tpl.serverPubKey,
          emulatorPubKey: tpl.emulatorPubKey,
        });
        if (bytesToHex(ExecutorContractHandler.createScript(serialized).pkScript) === target) return "executor";
      } catch {
        // Skip invalid candidate template parameters.
      }
    }
  }
  return null;
}

/**
 * The wallet's signing key when it strictly derives `address` under DefaultVtxo,
 * optional DelegateVtxo, or optional Executor renewal script templates.
 */
export function verifiedSignerKey(
  address: string,
  pubkey: string | undefined,
  serverKey: Uint8Array,
  exit: bigint,
  opts?: SignerScriptOptions,
): Uint8Array | undefined {
  const candidate = parseXOnlyPubkey(pubkey);
  if (!candidate) return undefined;
  const decoded = ArkAddress.decode(address.trim());
  return matchSignerScript(decoded, candidate, serverKey, exit, opts) ? candidate : undefined;
}

/**
 * Resolve how a wallet's `pubkey` binds to its receive `address` across all wallet modes:
 * - `"default"` / `"delegate"` / `"executor"`: `pubkey` directly derives `address`
 * - `"wallet"`: valid on-curve signing key from a connected wallet paired with a distinct
 *   payout script (e.g. HD mnemonic receive address, Executor auto-renewal with wallet-chosen
 *   renewal params, custom CSV exit, or multisig/hardware script)
 * - `"pasted"`: address pasted manually without a signing key (`vtxoTaprootKey` fallback)
 * - `"invalid"`: malformed/off-curve key, `vtxoTaprootKey` returned as pubkey, or collision
 *   with a server/emulator/oracle/backup/desk key
 */
export function resolveSignerBinding(
  input: {
    address: string;
    pubkey?: string;
    serverKey: Uint8Array;
    emulatorKey?: Uint8Array;
    exit: bigint;
    disallowedKeys?: ReadonlyArray<string | Uint8Array | null | undefined>;
  } & SignerScriptOptions,
): SignerBinding {
  const decoded = ArkAddress.decode(input.address.trim());
  const payoutKey = xOnly(decoded.vtxoTaprootKey);
  if (!input.pubkey?.trim()) return { kind: "pasted", payoutKey };
  const candidate = parseXOnlyPubkey(input.pubkey);
  if (!candidate) return { kind: "invalid", payoutKey };
  const candidateHex = bytesToHex(candidate);
  if (candidateHex === bytesToHex(payoutKey)) return { kind: "invalid", payoutKey };
  const forbidden = new Set<string>([bytesToHex(xOnly(input.serverKey))]);
  if (input.emulatorKey) forbidden.add(bytesToHex(xOnly(input.emulatorKey)));
  for (const item of input.disallowedKeys ?? []) {
    if (!item) continue;
    const key = typeof item === "string" ? parseXOnlyPubkey(item) : xOnly(item);
    if (key) forbidden.add(bytesToHex(key));
  }
  if (forbidden.has(candidateHex)) return { kind: "invalid", payoutKey };
  const matched = matchSignerScript(decoded, candidate, input.serverKey, input.exit, input);
  return { kind: matched ?? "wallet", signerKey: candidate, payoutKey };
}

/** Build the wallet's canonical baseline `DefaultVtxo` address for a given x-only signer pubkey and Arkade server key. */
export function baselineDefaultAddress(
  signerPubkeyHex: string,
  serverKey: Uint8Array,
  profile: Pick<NetworkProfile, "hrp" | "exit">,
): { address: string; pkScript: string; signerKey: Uint8Array } {
  const clean = cleanHex64(signerPubkeyHex);
  if (!clean || clean === "0".repeat(64)) throw new Error("Signer pubkey must be a 64-hex x-only public key");
  const signerKey = hexToBytes(clean);
  const script = payoutVtxo(signerKey, serverKey, profile.exit);
  return {
    address: script.address(profile.hrp, xOnly(serverKey)).encode(),
    pkScript: bytesToHex(script.pkScript),
    signerKey,
  };
}

export function termsFrom(
  req: Omit<FundRequest, "userAddress" | "userPubkey">,
  user: Pick<UserBinding, "signerKey" | "payoutKey" | "serverKey" | "emulatorKey">,
  profile: NetworkProfile,
): Terms {
  const userPk = user.signerKey ?? user.payoutKey;
  const userPayout = user.payoutKey;
  const deskPk = hexToBytes(req.deskPkHex);
  const exit = req.exit ?? profile.exit;
  return {
    side: req.side,
    kind: req.kind,
    strike: req.strike,
    limit: req.limit,
    collateral: req.collateral,
    premium: req.premium,
    ...(req.intentPremium !== undefined ? { intentPremium: req.intentPremium } : {}),
    expiry: req.expiry,
    deadline: req.deadline,
    exit,
    writerPk: req.side === 0 ? userPk : deskPk,
    payoutKey: req.side === 0 ? userPayout : undefined,
    holderPk: req.side === 0 ? deskPk : userPk,
    holderPayoutKey: req.side === 0 ? undefined : userPayout,
    oraclePk: hexToBytes(req.oraclePkHex.toLowerCase()),
    backupPk: req.backupPkHex ? hexToBytes(req.backupPkHex) : undefined,
    voidAfter: req.voidAfter ?? profile.voidAfter,
    fallbackDelay: req.fallbackDelay ?? profile.fallbackDelay,
    finalExitDelay: req.finalExitDelay ?? profile.finalExitDelay,
    programId: req.programId ?? OPTION_VAULT_PROGRAM_ID,
    serverKey: user.serverKey,
    emulatorKey: user.emulatorKey,
    hrp: profile.hrp,
  };
}

export function storedTerms(
  p: StoredTerms,
  serverKey: Uint8Array,
  emulatorKey: Uint8Array,
  hrp: string,
): Terms {
  return {
    side: p.side,
    kind: p.kind,
    strike: BigInt(p.strike),
    limit: BigInt(p.limit),
    collateral: BigInt(p.collateral),
    premium: BigInt(p.premium),
    ...(p.intentPremium ? { intentPremium: BigInt(p.intentPremium) } : {}),
    expiry: BigInt(p.expiry),
    deadline: BigInt(p.deadline),
    exit: BigInt(p.exit),
    writerPk: hexToBytes(p.writerPubkey),
    payoutKey: directPayoutKey(p.writerPubkey, p.writerPkScript),
    holderPk: hexToBytes(p.holderPubkey),
    holderPayoutKey: directPayoutKey(p.holderPubkey, p.holderPkScript),
    oraclePk: hexToBytes(p.oraclePubkey),
    backupPk: hexToBytes(p.backupPubkey),
    voidAfter: BigInt(p.voidAfter),
    fallbackDelay: BigInt(p.fallbackDelay),
    finalExitDelay: BigInt(p.finalExitDelay),
    programId: p.programId ?? OPTION_VAULT_V1_PROGRAM_ID,
    serverKey,
    emulatorKey,
    hrp,
  };
}

type SessionState = {
  client: Awaited<ReturnType<typeof arkade.Arkade.connect>>;
  network: string;
};

function throwaway(): SingleKey {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  if (bytes.every((b) => b === 0)) bytes[0] = 1;
  return SingleKey.fromHex(bytesToHex(bytes));
}

export type SovereignSession = {
  config: ResolvedSovereignConfig;
  indexer: RestIndexerProvider;
  parseAddress(raw: string): string;
  sessionKeys(): Promise<{ serverKey: Uint8Array; emulatorKey: Uint8Array }>;
  userBinding(address: string, pubkey?: string, exit?: bigint): Promise<UserBinding>;
  openStored(p: StoredTerms): Promise<{
    client: SessionState["client"];
    terms: Terms;
    bound: ReturnType<typeof bindContracts>;
    intent: ReturnType<SessionState["client"]["contract"]>;
    vault: ReturnType<SessionState["client"]["contract"]>;
  }>;
  registerIntent(p: StoredTerms): Promise<string>;
  onContractEvent(cb: (event: ContractEvent) => void): Promise<() => void>;
  cancelIntent(p: StoredTerms): Promise<string>;
  settleVault(
    p: StoredTerms & { fillTxid?: string; vaultTxid?: string },
    opts: {
      expectedOraclePubkey: string;
      oracleFixingUrl?: string;
      now?: number;
      signal?: AbortSignal;
      fetchFixing?: typeof fetchOracleFixing;
    },
  ): Promise<SettleVaultOutcome>;
  refundVault(p: StoredTerms & { fillTxid?: string; vaultTxid?: string }, now?: number): Promise<RefundOutcome>;
  reboardVault(p: StoredTerms & { fillTxid?: string; vaultTxid?: string }, signal?: AbortSignal): Promise<{ result: "reboarded"; commitmentTxid: string; intentId: string } | { result: "missing" }>;
  registerExecutorDelegations(p: StoredTerms, timeoutMs?: number): Promise<PositionDelegations>;
  registerBatchCancelDelegation(bound: BoundBatchIntent, timeoutMs?: number): Promise<boolean>;
  cancelBatchIntent(input: {
    userPubkey: string;
    userPkScript: string;
    userDeposit: bigint;
    userPayout: bigint;
    legs: ReadonlyArray<{ vaultPkScript: string; collateral: bigint }>;
    deadline: number;
    exit: number;
  }): Promise<string>;
  dispose(): void;
};

export function createSession(config: ResolvedSovereignConfig): SovereignSession {
  const indexer = new RestIndexerProvider(config.arkUrl);
  let managerPromise: Promise<ContractManager> | null = null;
  let sessionPromise: Promise<SessionState> | null = null;
  let cachedExecutor: Promise<Executor | undefined> | null = null;
  let disposed = false;

  function contracts(): Promise<ContractManager> {
    if (disposed) return Promise.reject(new Error("Sovereign client has been disposed."));
    managerPromise ??= ContractManager.create({
      indexerProvider: indexer,
      contractRepository: config.storageMode === "memory" ? new InMemoryContractRepository() : new IndexedDBContractRepository(),
      walletRepository: config.storageMode === "memory" ? new InMemoryWalletRepository() : new IndexedDBWalletRepository(),
      vtxoSyncMaxAgeMs: 60_000,
    });
    return managerPromise;
  }

  function session(): Promise<SessionState> {
    if (disposed) return Promise.reject(new Error("Sovereign client has been disposed."));
    if (!sessionPromise) {
      sessionPromise = (async () => {
        const ark = new RestArkProvider(config.arkUrl);
        const info = await ark.getInfo();
        const got = networkProfile(info.network);
        if (got.id !== config.profile.id) throw new Error(`This client requires ${config.profile.label}.`);
        const client = await arkade.Arkade.connect({
          arkade: ark,
          indexer,
          emulator: new RestEmulatorProvider(config.emulatorUrl),
          identity: throwaway(),
          contractManager: await contracts(),
          network: networkByName(info.network),
        });
        return { client, network: got.id };
      })();
      sessionPromise.catch(() => {
        sessionPromise = null;
      });
    }
    return sessionPromise;
  }

  function parseAddress(raw: string): string {
    const trimmed = raw.trim();
    let decoded: ArkAddress;
    try {
      decoded = ArkAddress.decode(trimmed);
    } catch {
      throw new Error(`Paste a ${config.profile.label} wallet address. It starts with ${config.profile.hrp}.`);
    }
    if (decoded.hrp !== config.profile.hrp) {
      throw new Error(`Paste a ${config.profile.label} address. It starts with ${config.profile.hrp}.`);
    }
    return decoded.encode();
  }

  async function openStored(p: StoredTerms) {
    const { client } = await session();
    if (!client.emulator || !client.emulatorKey || !client.indexer) throw new Error("The emulator is missing.");
    const terms = storedTerms(p, client.serverKey, client.emulatorKey, config.profile.hrp);
    const bound = bindContracts(terms);
    const intent = client.contract(intentProgram(), bound.intent);
    const vault = client.contract(optionVaultProgram(terms.programId), bound.vault);
    return { client, terms, bound, intent, vault };
  }

  function connectExecutor(serverKey: Uint8Array, emulatorKey: Uint8Array): Promise<Executor | undefined> {
    if (!config.executorUrl || config.executorUrl === "none") return Promise.resolve(undefined);
    cachedExecutor ??= Executor.connect(config.executorUrl, { serverKey, emulatorKey })
      .catch(() => undefined)
      .then((executor) => {
        if (!executor) cachedExecutor = null;
        return executor;
      });
    return cachedExecutor;
  }

  return {
    config,
    indexer,
    parseAddress,

    async sessionKeys() {
      const { client } = await session();
      if (!client.emulatorKey) throw new Error("The emulator key is missing.");
      return { serverKey: client.serverKey, emulatorKey: client.emulatorKey };
    },

    async userBinding(address: string, pubkey?: string, exit: bigint = config.profile.exit) {
      const decoded = ArkAddress.decode(parseAddress(address));
      const { client, network } = await session();
      if (!client.emulatorKey) throw new Error("The emulator key is missing.");
      await assertServerExit(config.arkUrl, exit);
      if (bytesToHex(xOnly(client.serverKey)) !== bytesToHex(xOnly(decoded.serverPubKey))) {
        throw new Error("That address belongs to a different wallet service.");
      }
      const binding = resolveSignerBinding({
        address: decoded.encode(),
        pubkey,
        serverKey: client.serverKey,
        emulatorKey: client.emulatorKey,
        exit,
        disallowedKeys: [
          config.oraclePubkey,
          config.backupPubkey,
          ...config.desks.map((desk) => desk.pubkey),
        ],
      });
      return {
        pubkey: bytesToHex(binding.signerKey ?? binding.payoutKey),
        pkScript: bytesToHex(decoded.pkScript),
        address: decoded.encode(),
        network,
        signerKey: binding.signerKey,
        payoutKey: binding.payoutKey,
        bindingKind: binding.kind,
        serverKey: client.serverKey,
        emulatorKey: client.emulatorKey,
      };
    },

    openStored,

    async registerIntent(p: StoredTerms) {
      const { intent } = await openStored(p);
      await intent.register();
      return bytesToHex(intent.pkScript);
    },

    async onContractEvent(cb: (event: ContractEvent) => void) {
      const manager = await contracts();
      return manager.onContractEvent(cb);
    },

    async cancelIntent(p: StoredTerms) {
      const { intent, bound } = await openStored(p);
      const manager = await contracts();
      await intent.register().catch(() => undefined);
      await manager.refreshVtxos({ scripts: [bytesToHex(intent.pkScript)], after: 0 });
      const coins = (await intent.getUtxos()).filter((item) => BigInt(item.value) > DUST_SATS);
      if (!coins.length) throw new Error("No coin on this address.");
      let last = "";
      for (const coin of coins) {
        const sent = await intent.functions.cancel().from(coin).to(bound.userPkScript, BigInt(coin.value)).send();
        last = sent.txid;
      }
      return last;
    },

    async settleVault(p, opts): Promise<SettleVaultOutcome> {
      const pinnedOracle = cleanHex64(opts.expectedOraclePubkey);
      if (!pinnedOracle || p.oraclePubkey.trim().toLowerCase() !== pinnedOracle) {
        return { result: "mismatch", error: "oracle pubkey mismatch" };
      }
      const now = opts.now ?? Math.floor(Date.now() / 1000);
      if (now < p.expiry + Number(FIX_EXPIRY_LAG)) {
        return { result: "waiting", reason: "early" };
      }
      const fixingUrl = opts.oracleFixingUrl?.trim() || config.oracleFixingUrl;
      if (!fixingUrl) {
        return { result: "unavailable", error: "oracle fixing URL not configured" };
      }
      const fetcher = opts.fetchFixing ?? fetchOracleFixing;
      let fetched: Awaited<ReturnType<typeof fetchOracleFixing>>;
      try {
        fetched = await fetcher(fixingUrl, p.expiry, pinnedOracle, opts.signal);
      } catch (err) {
        return { result: "unavailable", error: err instanceof Error ? err.message : String(err) };
      }
      if (!fetched.fixing) {
        if (fetched.invalidSignature) {
          return { result: "mismatch", error: fetched.error ?? "invalid fixing signature" };
        }
        // STRICT: Only HTTP 404 ("no sample") may classify as unfixed (void-refundable).
        // 425 ("waiting for close print"), 400, 500, 502, and network failures are transient/unavailable.
        if (fetched.status === 404) {
          return { result: "unfixed" };
        }
        return { result: "unavailable", status: fetched.status, error: fetched.error };
      }
      const { client, terms } = await openStored(p);
      return settleOptionQuote({
        chain: client.indexer!,
        serverKey: client.serverKey,
        emulatorKey: client.emulatorKey!,
        emulator: client.emulator!,
        checkpoint: client.checkpoint,
        fillTxid: p.vaultTxid || p.fillTxid || undefined,
        terms,
        fixing: fetched.fixing,
        now,
      });
    },

    async refundVault(p, now = Math.floor(Date.now() / 1000)) {
      const { client, terms } = await openStored(p);
      return refundOptionQuote({
        chain: client.indexer!,
        serverKey: client.serverKey,
        emulatorKey: client.emulatorKey!,
        emulator: client.emulator!,
        checkpoint: client.checkpoint,
        fillTxid: p.vaultTxid || p.fillTxid || undefined,
        terms,
        now,
      });
    },

    async reboardVault(p, signal) {
      const { client, terms } = await openStored(p);
      return reboardOptionVault({
        client,
        terms,
        fillTxid: p.vaultTxid || p.fillTxid || undefined,
        signal,
      });
    },

    async registerExecutorDelegations(p, timeoutMs): Promise<PositionDelegations> {
      const work = (async (): Promise<PositionDelegations> => {
        try {
          const { client, terms, bound } = await openStored(p);
          const executor = await connectExecutor(client.serverKey, client.emulatorKey!);
          if (!executor) return { cancel: false, reboard: false };
          const cancelId = await executor.ensureTemplate("cancel_intent", OPTION_INTENT_ARTIFACT, cancelIntentTemplate);
          const cancel = cancelId ? await executor.delegate(cancelIntentDelegation(cancelId, bound)) : false;
          const programId = terms.programId ?? OPTION_VAULT_V1_PROGRAM_ID;
          const reboardName = reboardVaultTemplateName(programId);
          const reboardId = await executor.ensureTemplate(reboardName, optionVaultArtifactFor(programId), (id) => reboardVaultTemplate(id));
          const reboard = reboardId ? await executor.delegate(reboardVaultDelegation(reboardId, bound)) : false;
          return { cancel, reboard };
        } catch {
          return { cancel: false, reboard: false };
        }
      })();
      if (!timeoutMs || timeoutMs <= 0) return work;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work,
          new Promise<PositionDelegations>((resolve) => {
            timer = setTimeout(() => resolve({ cancel: false, reboard: false }), timeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    async registerBatchCancelDelegation(bound: BoundBatchIntent, timeoutMs?: number): Promise<boolean> {
      const work = (async (): Promise<boolean> => {
        try {
          const { client } = await session();
          const executor = await connectExecutor(client.serverKey, client.emulatorKey!);
          if (!executor) return false;
          const id = await executor.ensureTemplate(
            "cancel_batch_intent_v1",
            BATCH_OPTION_INTENT_ARTIFACT,
            cancelBatchIntentTemplate,
          );
          if (!id) return false;
          return executor.delegate(cancelBatchIntentDelegation(id, bound));
        } catch {
          return false;
        }
      })();
      if (!timeoutMs || timeoutMs <= 0) return work;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work,
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    async cancelBatchIntent(input): Promise<string> {
      const state = await session();
      const bound = bindBatchIntent({
        userPk: hexToBytes(input.userPubkey),
        userPkScript: hexToBytes(input.userPkScript),
        userDeposit: input.userDeposit,
        userPayout: input.userPayout,
        legs: input.legs.map((l) => ({
          vaultPkScript: hexToBytes(l.vaultPkScript),
          collateral: l.collateral,
        })),
        deadline: BigInt(input.deadline),
        exit: BigInt(input.exit),
        serverKey: state.client.serverKey,
        emulatorKey: state.client.emulatorKey!,
        hrp: config.profile.hrp,
      });
      const intent = state.client.contract(batchIntentProgram(), bound.intent);
      const coins = (await indexer.getVtxos({ scripts: [bytesToHex(bound.intentPkScript)], spendableOnly: true })).vtxos
        .filter((c) => !c.isSpent && !c.spentBy);
      const coin = coins[0];
      if (!coin) throw new Error("No coin on this address");
      const sent = await intent.functions
        .cancel()
        .from(coin)
        .to([{ script: bound.userPkScript, amount: BigInt(coin.value) }])
        .send();
      return sent.txid;
    },

    dispose() {
      disposed = true;
      const mgr = managerPromise;
      managerPromise = null;
      sessionPromise = null;
      cachedExecutor = null;
      if (mgr) {
        void mgr
          .then((m) => {
            const closable = m as unknown as { dispose?: () => void; close?: () => void };
            closable.dispose?.();
            closable.close?.();
          })
          .catch(() => undefined);
      }
    },
  };
}
