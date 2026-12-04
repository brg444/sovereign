import {
  ArkAddress,
  BIP21,
  arkade,
  ContractManager,
  IndexedDBContractRepository,
  IndexedDBWalletRepository,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
  SingleKey,
  type ContractEvent,
} from "@arkade-os/sdk";

import intentArtifact from "../../contracts/option_intent.artifact.json" with { type: "json" };
import {
  DUST_SATS,
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  type OptionKind,
  type OptionSide,
} from "../../protocol/constants.ts";
import { assertServerExit, bindContracts, directPayoutKey, payoutVtxo, type Terms } from "../../protocol/contracts.ts";
import { cancelIntentDelegation, cancelIntentTemplate, Executor, reboardVaultDelegation, reboardVaultTemplate } from "../../protocol/executor.ts";
import { bytesToHex, hexToBytes, xOnly } from "../../protocol/hex.ts";
import { networkByName, networkProfile, type NetworkProfile } from "../../protocol/network.ts";
import { intentProgram, optionVaultArtifactFor, optionVaultProgram } from "../../protocol/programs.ts";
import { fetchOracleFixing } from "../../settle/oracle.ts";
import { refundOptionQuote, reboardOptionVault, settleOptionQuote, type RefundOutcome, type SettleOutcome } from "../../settle/vault.ts";
import { CONFIG } from "./config.ts";

export const ACTIVE_PROFILE: NetworkProfile = networkProfile(CONFIG.network);
export const ACTIVE_ARK_URL = CONFIG.arkUrl || ACTIVE_PROFILE.arkUrl;
export const ACTIVE_EMULATOR_URL = CONFIG.emulatorUrl || ACTIVE_PROFILE.emulatorUrl;
export const ACTIVE_EXECUTOR_URL = CONFIG.executorUrl || ACTIVE_PROFILE.executorUrl;
export const WALLET_URL = CONFIG.walletUrl || ACTIVE_PROFILE.walletUrl;
export const EXPLORER_TX_URL = CONFIG.explorerTxUrl || ACTIVE_PROFILE.explorerTxUrl;

/**
 * One OptionIntent / OptionVault pair, as the client and the desk both derive
 * it. `user*` is the client's wallet; `desk*` is the quoting desk.
 */
export type FundRequest = {
  side: OptionSide;
  kind: OptionKind;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
  premium: bigint;
  expiry: bigint;
  deadline: bigint;
  userAddress: string;
  userPubkey?: string;
  deskPkHex: string;
  oraclePkHex: string;
  backupPkHex?: string;
  voidAfter?: bigint;
  fallbackDelay?: bigint;
  finalExitDelay?: bigint;
  exit?: bigint;
  programId?: string;
};

export type UserBinding = {
  pubkey: string;
  pkScript: string;
  address: string;
  network: string;
  signerKey?: Uint8Array;
  payoutKey: Uint8Array;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
};

type Session = {
  client: Awaited<ReturnType<typeof arkade.Arkade.connect>>;
  network: string;
};

const indexer = new RestIndexerProvider(ACTIVE_ARK_URL);
let managerPromise: Promise<ContractManager> | null = null;
let sessionPromise: Promise<Session> | null = null;

function contracts(): Promise<ContractManager> {
  managerPromise ??= ContractManager.create({
    indexerProvider: indexer,
    contractRepository: new IndexedDBContractRepository(),
    walletRepository: new IndexedDBWalletRepository(),
    vtxoSyncMaxAgeMs: 60_000,
  });
  return managerPromise;
}

/** A throwaway key, kept in memory: Arkade.connect needs one, and every browser path here is unsigned. */
function throwaway(): SingleKey {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  if (bytes.every((b) => b === 0)) bytes[0] = 1;
  return SingleKey.fromHex(bytesToHex(bytes));
}

function session(): Promise<Session> {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const ark = new RestArkProvider(ACTIVE_ARK_URL);
      const info = await ark.getInfo();
      const got = networkProfile(info.network);
      if (got.id !== ACTIVE_PROFILE.id) throw new Error(`This page requires ${ACTIVE_PROFILE.label}.`);
      const client = await arkade.Arkade.connect({
        arkade: ark,
        indexer,
        emulator: new RestEmulatorProvider(ACTIVE_EMULATOR_URL),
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

/** The Arkade server's and emulator's keys, from the live server. */
export async function sessionKeys(): Promise<{ serverKey: Uint8Array; emulatorKey: Uint8Array }> {
  const { client } = await session();
  if (!client.emulatorKey) throw new Error("The emulator key is missing.");
  return { serverKey: client.serverKey, emulatorKey: client.emulatorKey };
}

export function paymentUri(address: string, sats: bigint): string {
  return BIP21.create({ ark: address, amount: Number(sats) / 1e8 });
}

const KEY_SUFFIX = ACTIVE_PROFILE.isMainnet ? "-mainnet-v1" : "-v1";
const ADDRESS_KEY = `sovereign-address${KEY_SUFFIX}`;
const PUBKEY_KEY = `sovereign-pubkey${KEY_SUFFIX}`;

/** Canonical address for the active network, or a sentence the page can show. */
export function parseAddress(raw: string): string {
  const trimmed = raw.trim();
  let decoded: ArkAddress;
  try {
    decoded = ArkAddress.decode(trimmed);
  } catch {
    throw new Error(`Paste a ${ACTIVE_PROFILE.label} wallet address. It starts with ${ACTIVE_PROFILE.hrp}.`);
  }
  if (decoded.hrp !== ACTIVE_PROFILE.hrp) {
    throw new Error(`Paste a ${ACTIVE_PROFILE.label} address. It starts with ${ACTIVE_PROFILE.hrp}.`);
  }
  return decoded.encode();
}

function storedHex(name: string): string | null {
  try {
    const raw = localStorage.getItem(name)?.trim().toLowerCase() ?? "";
    return /^[0-9a-f]{64}$/.test(raw) && raw !== "0".repeat(64) ? raw : null;
  } catch {
    return null;
  }
}

export function readAddress(): string | null {
  try {
    const raw = localStorage.getItem(ADDRESS_KEY)?.trim() ?? "";
    return raw ? parseAddress(raw) : null;
  } catch {
    return null;
  }
}

export function readPubkey(): string | null {
  return storedHex(PUBKEY_KEY);
}

export function saveAddress(raw: string, pubkey?: string): string {
  const address = parseAddress(raw);
  try {
    localStorage.setItem(ADDRESS_KEY, address);
    const hex = pubkey?.trim().toLowerCase() ?? "";
    if (/^[0-9a-f]{64}$/.test(hex) && hex !== "0".repeat(64)) localStorage.setItem(PUBKEY_KEY, hex);
    else localStorage.removeItem(PUBKEY_KEY);
  } catch {
    // Kept for this visit only.
  }
  return address;
}

export function clearAddress(): void {
  try {
    localStorage.removeItem(ADDRESS_KEY);
    localStorage.removeItem(PUBKEY_KEY);
  } catch {
    // Nothing stored.
  }
}

/** The wallet's signing key, only when it really produces this address. */
export function verifiedSignerKey(address: string, pubkey: string | undefined, serverKey: Uint8Array, exit: bigint): Uint8Array | undefined {
  const hex = pubkey?.trim().toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(hex) || hex === "0".repeat(64)) return undefined;
  const decoded = ArkAddress.decode(address.trim());
  const candidate = hexToBytes(hex);
  return bytesToHex(payoutVtxo(candidate, serverKey, exit).pkScript) === bytesToHex(decoded.pkScript) ? candidate : undefined;
}

export async function userBinding(address: string, pubkey?: string, exit: bigint = ACTIVE_PROFILE.exit): Promise<UserBinding> {
  const decoded = ArkAddress.decode(parseAddress(address));
  const { client, network } = await session();
  if (!client.emulatorKey) throw new Error("The emulator key is missing.");
  await assertServerExit(ACTIVE_ARK_URL, exit);
  if (bytesToHex(xOnly(client.serverKey)) !== bytesToHex(xOnly(decoded.serverPubKey))) {
    throw new Error("That address belongs to a different wallet service.");
  }
  const payoutKey = xOnly(decoded.vtxoTaprootKey);
  const signerKey = verifiedSignerKey(decoded.encode(), pubkey, client.serverKey, exit);
  return {
    pubkey: bytesToHex(signerKey ?? payoutKey),
    pkScript: bytesToHex(decoded.pkScript),
    address: decoded.encode(),
    network,
    signerKey,
    payoutKey,
    serverKey: client.serverKey,
    emulatorKey: client.emulatorKey,
  };
}

/**
 * Contract terms with the client on its side of the trade: the writer on
 * side 0 (Earn), the holder on side 1 (Protect). The desk takes the other.
 */
export function termsFrom(
  req: Omit<FundRequest, "userAddress" | "userPubkey">,
  user: Pick<UserBinding, "signerKey" | "payoutKey" | "serverKey" | "emulatorKey">,
): Terms {
  const userPk = user.signerKey ?? user.payoutKey;
  const userPayout = user.signerKey ? undefined : user.payoutKey;
  const deskPk = hexToBytes(req.deskPkHex);
  const exit = req.exit ?? ACTIVE_PROFILE.exit;
  return {
    side: req.side,
    kind: req.kind,
    strike: req.strike,
    limit: req.limit,
    collateral: req.collateral,
    premium: req.premium,
    expiry: req.expiry,
    deadline: req.deadline,
    exit,
    writerPk: req.side === 0 ? userPk : deskPk,
    payoutKey: req.side === 0 ? userPayout : undefined,
    holderPk: req.side === 0 ? deskPk : userPk,
    holderPayoutKey: req.side === 0 ? undefined : userPayout,
    oraclePk: hexToBytes(req.oraclePkHex.toLowerCase()),
    backupPk: req.backupPkHex ? hexToBytes(req.backupPkHex) : undefined,
    voidAfter: req.voidAfter ?? ACTIVE_PROFILE.voidAfter,
    fallbackDelay: req.fallbackDelay ?? ACTIVE_PROFILE.fallbackDelay,
    finalExitDelay: req.finalExitDelay ?? ACTIVE_PROFILE.finalExitDelay,
    programId: req.programId ?? OPTION_VAULT_PROGRAM_ID,
    serverKey: user.serverKey,
    emulatorKey: user.emulatorKey,
    hrp: ACTIVE_PROFILE.hrp,
  };
}

/**
 * A position as the page keeps it: every key and script the contracts were
 * bound to, read from the verified quote or from the desk's public
 * announcement. The contracts are rebuilt from these alone, the way the desk
 * and the settler rebuild them, so nothing depends on this browser's session.
 */
export type StoredTerms = {
  side: OptionSide;
  kind: OptionKind;
  strike: string;
  limit: string;
  collateral: string;
  premium: string;
  expiry: number;
  deadline: number;
  exit: number;
  voidAfter: number;
  fallbackDelay: number;
  finalExitDelay: number;
  writerPubkey: string;
  writerPkScript: string;
  holderPubkey: string;
  holderPkScript: string;
  oraclePubkey: string;
  backupPubkey: string;
  programId?: string;
};

export function storedTerms(p: StoredTerms, serverKey: Uint8Array, emulatorKey: Uint8Array): Terms {
  return {
    side: p.side,
    kind: p.kind,
    strike: BigInt(p.strike),
    limit: BigInt(p.limit),
    collateral: BigInt(p.collateral),
    premium: BigInt(p.premium),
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
    hrp: ACTIVE_PROFILE.hrp,
  };
}

/** The contracts of a stored position, with the connected Arkade client. */
export async function openStored(p: StoredTerms) {
  const { client } = await session();
  if (!client.emulator || !client.emulatorKey || !client.indexer) throw new Error("The emulator is missing.");
  const terms = storedTerms(p, client.serverKey, client.emulatorKey);
  const bound = bindContracts(terms);
  const intent = client.contract(intentProgram(), bound.intent);
  const vault = client.contract(optionVaultProgram(terms.programId), bound.vault);
  return { client, terms, bound, intent, vault };
}

/** What the client sends to open the position: collateral on side 0, premium on side 1. */
export function clientLocks(p: { side: OptionSide; collateral: bigint | string; premium: bigint | string }): bigint {
  return BigInt(p.side === 0 ? p.collateral : p.premium);
}

/** Register the intent with the contract manager so its coins are watched. Returns its pkScript. */
export async function registerIntent(p: StoredTerms): Promise<string> {
  const { intent } = await openStored(p);
  await intent.register();
  return bytesToHex(intent.pkScript);
}

export async function onContractEvent(cb: (event: ContractEvent) => void): Promise<() => void> {
  const manager = await contracts();
  return manager.onContractEvent(cb);
}

/** After the deadline, cancel returns every live coin above dust to the client's address. */
export async function cancelIntent(p: StoredTerms): Promise<string> {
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
}

/** Past the fixing window, anyone may submit the oracle's signed fixing to settle the vault. */
export async function settleVault(
  p: StoredTerms & { fillTxid?: string },
): Promise<SettleOutcome | { result: "waiting"; reason: string }> {
  const { client, terms } = await openStored(p);
  const fetched = await fetchOracleFixing("./oracle/fixing", p.expiry, p.oraclePubkey, AbortSignal.timeout(10_000));
  if (!fetched.fixing) {
    return { result: "waiting", reason: fetched.error ?? "fixing not ready yet" };
  }
  return settleOptionQuote({
    chain: client.indexer!,
    serverKey: client.serverKey,
    emulatorKey: client.emulatorKey!,
    emulator: client.emulator!,
    checkpoint: client.checkpoint,
    fillTxid: p.fillTxid || undefined,
    terms,
    fixing: fetched.fixing,
    now: Math.floor(Date.now() / 1000),
  });
}

/** Past the void window, anyone may return the premium to the holder and the rest to the writer. */
export async function refundVault(p: StoredTerms & { fillTxid?: string }): Promise<RefundOutcome> {
  const { client, terms } = await openStored(p);
  return refundOptionQuote({
    chain: client.indexer!,
    serverKey: client.serverKey,
    emulatorKey: client.emulatorKey!,
    emulator: client.emulator!,
    checkpoint: client.checkpoint,
    fillTxid: p.fillTxid || undefined,
    terms,
    now: Math.floor(Date.now() / 1000),
  });
}

/** Bring a vault that was unrolled onto Bitcoin back offchain, unchanged. */
export async function reboardVault(p: StoredTerms & { fillTxid?: string }) {
  const { client, terms } = await openStored(p);
  return reboardOptionVault({ client, terms, fillTxid: p.fillTxid || undefined });
}

let cachedExecutor: Promise<Executor | undefined> | null = null;
function connectExecutor(serverKey: Uint8Array, emulatorKey: Uint8Array): Promise<Executor | undefined> {
  if (!ACTIVE_EXECUTOR_URL || ACTIVE_EXECUTOR_URL === "none") return Promise.resolve(undefined);
  cachedExecutor ??= Executor.connect(ACTIVE_EXECUTOR_URL, { serverKey, emulatorKey })
    .catch(() => undefined)
    .then((executor) => {
      // A brief outage should not turn delegation off for the rest of the visit.
      if (!executor) cachedExecutor = null;
      return executor;
    });
  return cachedExecutor;
}

/** Best effort: executord refunds an unfilled intent and renews the vault without the page open. */
export async function registerExecutorDelegations(p: StoredTerms): Promise<{ cancel: boolean; reboard: boolean }> {
  try {
    const { client, terms, bound } = await openStored(p);
    const executor = await connectExecutor(client.serverKey, client.emulatorKey!);
    if (!executor) return { cancel: false, reboard: false };
    const cancelId = await executor.ensureTemplate("cancel_intent", intentArtifact as arkade.ContractArtifact, cancelIntentTemplate);
    const cancel = cancelId ? await executor.delegate(cancelIntentDelegation(cancelId, bound)) : false;
    const programId = terms.programId ?? OPTION_VAULT_V1_PROGRAM_ID;
    const reboardName = programId === OPTION_VAULT_V1_PROGRAM_ID ? "reboard_vault" : "reboard_vault_v2";
    const reboardId = await executor.ensureTemplate(reboardName, optionVaultArtifactFor(programId), (id) => reboardVaultTemplate(id));
    const reboard = reboardId ? await executor.delegate(reboardVaultDelegation(reboardId, bound)) : false;
    return { cancel, reboard };
  } catch {
    return { cancel: false, reboard: false };
  }
}
