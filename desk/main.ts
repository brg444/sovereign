import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import path from "node:path";

import {
  arkade,
  DefaultVtxo,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
  SingleKey,
  Wallet,
} from "@arkade-os/sdk";

import {
  BATCH_OPTION_INTENT_V1_PROGRAM_ID,
  DEFAULT_MAX_BUILDER_FEE_BPS,
  DEFAULT_RELAYS,
  DESK_SPREAD_BPS,
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_MAX_TENOR_S,
  OPTION_MIN_TENOR_S,
  OPTION_VAULT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
  PAIR,
  type OptionKind,
  type OptionSide,
} from "../protocol/constants.ts";
import { bindBatchIntent } from "../protocol/batch.ts";
import {
  assertServerExit,
  bindContracts,
  directPayoutKey,
  payoutVtxo,
  type Terms,
} from "../protocol/contracts.ts";
import { fetchSurface, optionVol, surfaceStatus } from "../protocol/deribit.ts";
import { Executor, reboardVaultDelegation, reboardVaultTemplate, reboardVaultTemplateName } from "../protocol/executor.ts";
import { fetchNetworkHashprice, type NetworkHashprice } from "../protocol/hashprice.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import { ALL_OPTION_KINDS, DEFAULT_DESK_KINDS } from "../protocol/kinds.ts";
import {
  parsePosition,
  parseWire,
  type BatchRfqRequest,
  type CloseRequest,
  type CloseSubmit,
  type OptionPosition,
  type QuoteLimits,
  type RfqRequest,
  type RfqStatus,
} from "../protocol/messages.ts";
import { assertNetworkMatch, networkProfile } from "../protocol/network.ts";
import { connectTransport, nostrPubkey, type Incoming } from "../protocol/nostr.ts";
import { coveredCallTiers } from "../protocol/pricing.ts";
import { batchIntentProgram, intentProgram, optionVaultArtifactFor } from "../protocol/programs.ts";
import { openSqliteStorage, revision, writeJsonFile } from "../protocol/sqlite-storage.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { fetchOracleFixing, fetchOracleStatus, parseOracleKey, parseOracleLatest, serviceOrigin, type OracleLatest } from "../settle/oracle.ts";
import { duePositions, settlementPositions, termsFor as watchTermsFor } from "../settle/positions.ts";
import { Progress } from "../settle/progress.ts";
import { reboardOptionVault, refundOptionQuote, settleOptionQuote } from "../settle/vault.ts";
import { createDeskApiHandler, type VaultCoinView } from "./api.ts";
import { batchFillAllowed, processBatchRfqRequest, type BatchHandlerContext } from "./batch-handler.ts";
import { Book, hasOracle, outlay, pageQuotes, quoteCounts, type BatchRow, type QuoteFilter, type QuoteRow } from "./book.ts";
import { CloseCoordinator, fetchClosedVaultTxid, fetchLiveVaultPrev, type CloseDeskContext } from "./close.ts";
import { countFill, countQuote, emptyHour, hourLine, msUntilNextHour } from "./digest.ts";
import { fillBatchQuote } from "./fill-batch.ts";
import { fillQuote, type OptionFillVerdict } from "./fill.ts";
import { finalizeDeskSpends, pendingOutpoints } from "./finalize.ts";
import { adverseOptionSpotAndFair, coinOutlives, optionFillAllowed, optionSpot } from "./guards.ts";
import { maintainDeskCoins } from "./maintain.ts";
import { createArkadePoolAdapter, PoolManager } from "./pools.ts";
import { AsyncMutex, RfqLimiter } from "./rate-limit.ts";
import { processRfqRequest, resolveVolForKind } from "./rfq-handler.ts";
import { spotCents } from "./spot.ts";

/**
 * Sovereign institutional RFQ market-making desk:
 * - Phase 1A flagship: BTC/USD Covered Calls ("Bitcoin Discount Certificates", side 0, kind 0)
 * - Full converged support for side 0 & side 1 across kinds 0..3 (Covered Call, Inverse Put, Put Spread, Call Spread)
 * - Nostr NIP-44 RFQ quoting, NIP-78 public position announcements, executord vault reboarding,
 *   and HTTP telemetry (`GET /status`, `GET /tiers`, `GET /quotes`, `POST /drain`).
 *
 *   DESK_KEY              32-byte hex. Nostr pubkey and desk signing key.
 *   ORACLE_URL            oracle origin. Polled for oraclePubkey and latest DIA spot.
 *   ORACLE_PUBKEY         optional 64-hex x-only pubkey pinning the expected oracle key.
 *   BACKUP_EMULATOR_PUBKEY required on Bitcoin mainnet; independent Tier-2 recovery key.
 *   RELAYS                comma-separated websocket URLs (default wss://nostr.arkade.sh).
 *   ARK_URL               default from NETWORK profile.
 *   EMULATOR_URL          default from NETWORK profile.
 *   EXECUTOR_URL          default from NETWORK profile ("none" disables).
 *   DATA_DIR              quote book + sqlite wallet. Default ./data.
 *   PORT                  status HTTP. Default 8788.
 *   HOST                  default 127.0.0.1.
 *   DESK_STRIKE_CAP       per-strike notional collateral cap in sats.
 *   DESK_TOTAL_CAP        total open notional collateral cap in sats.
 *   DESK_VOL              optional annualized vol override (default: Deribit BTC option surface).
 *   DESK_SPREAD_BPS       desk spread in basis points of option fair value (default 1000 = 10%).
 *   DESK_ALLOWED_KINDS    comma-separated kinds to quote (default "0,1,2,3").
 *   DESK_ALLOWED_SIDES    comma-separated sides to quote (default "0,1").
 *   DESK_MIN_TENOR_S      minimum time to expiry in seconds (default 300).
 *   DESK_MAX_TENOR_S      maximum time to expiry in seconds (default 180d).
 *   DESK_LOG              set to "debug" to log each quote. Default is one digest line per hour.
 */

const YEAR = 365 * 24 * 60 * 60;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function bigintEnv(name: string, fallback: bigint): bigint {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error(`${name} must be a positive integer`);
  return BigInt(raw);
}

function parseIntList<T extends number>(raw: string | undefined, allowed: readonly T[]): T[] {
  if (!raw?.trim()) return [...allowed];
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (!parts.length || parts.some((n) => !allowed.includes(n as T))) {
    throw new Error(`invalid list "${raw}"; allowed: ${allowed.join(",")}`);
  }
  return [...new Set(parts)] as T[];
}

const deskKeyHex = required("DESK_KEY");
const oracleUrl = serviceOrigin(required("ORACLE_URL"));
const secret = hexToBytes(deskKeyHex);
if (secret.length !== 32) throw new Error("DESK_KEY must be 32 bytes");

const requestedNetwork = process.env.NETWORK?.trim();
const defaults = networkProfile(requestedNetwork);
const dataDir = process.env.DATA_DIR?.trim() || "data";
const port = Number(process.env.PORT ?? "8788");
const host = process.env.HOST?.trim() || "127.0.0.1";
const arkUrl = process.env.ARK_URL?.trim() || defaults.arkUrl;
const emulatorUrl = process.env.EMULATOR_URL?.trim() || defaults.emulatorUrl;
const relays = (process.env.RELAYS ?? DEFAULT_RELAYS.join(",")).split(",").map((item) => item.trim()).filter(Boolean);
const oracleAdmin = process.env.ORACLE_ADMIN?.trim() || "";
const deskAdmin = process.env.DESK_ADMIN?.trim() || oracleAdmin;
let draining = process.env.DESK_DRAIN === "1" || process.env.DESK_DRAIN?.trim().toLowerCase() === "true";
const caps = {
  perStrike: bigintEnv("DESK_STRIKE_CAP", defaults.deskStrikeCap),
  total: bigintEnv("DESK_TOTAL_CAP", defaults.deskTotalCap),
};
const volOverride = process.env.DESK_VOL?.trim() ? Number(process.env.DESK_VOL) : null;
if (volOverride != null && !(volOverride > 0 && volOverride < 5)) {
  throw new Error("DESK_VOL must be a vol between 0 and 5");
}
if (!Number.isInteger(port) || port < 1) throw new Error("PORT");
const spreadBps = process.env.DESK_SPREAD_BPS?.trim() ? Number(process.env.DESK_SPREAD_BPS) : DESK_SPREAD_BPS;
if (!Number.isFinite(spreadBps) || spreadBps < 0 || spreadBps >= 5_000) {
  throw new Error("DESK_SPREAD_BPS must be in [0, 5000)");
}
const closeSpreadBps = process.env.DESK_CLOSE_SPREAD_BPS?.trim() ? Number(process.env.DESK_CLOSE_SPREAD_BPS) : spreadBps;
if (!Number.isFinite(closeSpreadBps) || closeSpreadBps < 0 || closeSpreadBps >= 5_000) {
  throw new Error("DESK_CLOSE_SPREAD_BPS must be in [0, 5000)");
}
const renewalWindowS = process.env.DESK_RENEWAL_WINDOW_S?.trim() ? Number(process.env.DESK_RENEWAL_WINDOW_S) : 86_400;
if (!Number.isInteger(renewalWindowS) || renewalWindowS < 60) {
  throw new Error("DESK_RENEWAL_WINDOW_S must be an integer >= 60");
}
const allowedKinds = process.env.DESK_ALLOWED_KINDS?.trim()
  ? parseIntList<OptionKind>(process.env.DESK_ALLOWED_KINDS, ALL_OPTION_KINDS)
  : [...DEFAULT_DESK_KINDS];
const allowedSides = parseIntList<OptionSide>(process.env.DESK_ALLOWED_SIDES, [0, 1]);
const maxBuilderFeeBps = process.env.DESK_MAX_BUILDER_FEE_BPS?.trim()
  ? Number(process.env.DESK_MAX_BUILDER_FEE_BPS)
  : DEFAULT_MAX_BUILDER_FEE_BPS;
if (!Number.isInteger(maxBuilderFeeBps) || maxBuilderFeeBps < 0 || maxBuilderFeeBps > 1_000) {
  throw new Error("DESK_MAX_BUILDER_FEE_BPS must be an integer in [0, 1000]");
}
const deskVaultPrograms: readonly string[] = [OPTION_VAULT_V2_PROGRAM_ID, OPTION_VAULT_V3_PROGRAM_ID];
const deskIntentPrograms: readonly string[] = [OPTION_INTENT_V1_PROGRAM_ID, BATCH_OPTION_INTENT_V1_PROGRAM_ID];
const minTenorS = process.env.DESK_MIN_TENOR_S?.trim() ? Number(process.env.DESK_MIN_TENOR_S) : OPTION_MIN_TENOR_S;
const poolsEnabled = process.env.DESK_POOLS_ENABLED?.trim() !== "0" && process.env.DESK_POOLS_ENABLED?.trim()?.toLowerCase() !== "false";
const poolTenors = (process.env.DESK_POOL_TENORS?.trim() || "30,90")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n >= 7 && n <= 180);
const poolMaxUnits = bigintEnv("DESK_POOL_MAX_UNITS", 1000n);
const maxTenorS = process.env.DESK_MAX_TENOR_S?.trim() ? Number(process.env.DESK_MAX_TENOR_S) : OPTION_MAX_TENOR_S;
if (!Number.isInteger(minTenorS) || minTenorS < 60 || !Number.isInteger(maxTenorS) || maxTenorS < minTenorS) {
  throw new Error("invalid DESK_MIN_TENOR_S / DESK_MAX_TENOR_S");
}

function optionalOraclePubkeyFromEnv(): string | null {
  const raw = process.env.ORACLE_PUBKEY?.trim().toLowerCase();
  if (!raw) return null;
  if (!/^[0-9a-f]{64}$/.test(raw)) throw new Error("ORACLE_PUBKEY must be 64-hex x-only");
  return raw;
}

const identity = SingleKey.fromHex(deskKeyHex);
const book = await Book.open(dataDir);
const ownVaults = await Progress.open(path.join(dataDir, "settle"));
const positionsExportFile = path.join(dataDir, "positions.json");
let ownVaultsSeeded = false;
for (const row of book.list()) {
  const position = row.status === "filled" && row.fillTxid
    ? parsePosition({
        v: 1,
        type: "option_position",
        program_id: row.programId ?? OPTION_VAULT_V1_PROGRAM_ID,
        rfq_id: row.rfqId,
        pair: PAIR,
        side: row.side,
        kind: row.kind,
        collateral: row.collateral,
        premium: row.premium,
        strike: row.strike,
        limit: row.limit,
        expiry: row.expiry,
        exit: row.exit,
        writer_pubkey: row.writerPubkey,
        writer_pk_script: row.writerPkScript,
        holder_pubkey: row.holderPubkey,
        holder_pk_script: row.holderPkScript,
        oracle_pubkey: row.oraclePubkey,
        backup_pubkey: row.backupPubkey,
        void_after: row.voidAfter,
        fallback_delay: row.fallbackDelay,
        final_exit_delay: row.finalExitDelay,
        vault_address: row.vaultAddress,
        fill_txid: row.fillTxid,
      })
    : null;
  if (position && ownVaults.remember(position)) ownVaultsSeeded = true;
}
if (ownVaultsSeeded) await ownVaults.save();
await writeJsonFile(positionsExportFile, { positions: ownVaults.positions() });
const forgotten = book.prune(Math.floor(Date.now() / 1000));
if (forgotten.length) {
  await book.save();
  console.log("dropped", forgotten.length, "finished quotes");
}
let hour = emptyHour();
const storage = await openSqliteStorage(dataDir);
const envOraclePubkey = optionalOraclePubkeyFromEnv();
const indexer = new RestIndexerProvider(arkUrl);
const ark = new RestArkProvider(arkUrl);
if (typeof EventSource === "undefined") {
  throw new Error("Contract events need Node's EventSource. Start the desk with --experimental-eventsource.");
}

const walletContracts = new Set(["default", "boarding", "delegate"]);
let unwatched = 0;
let after: string | undefined;
do {
  const page = await storage.contractRepository.getContractsPage(undefined, { limit: 500, after });
  for (const contract of page.items) {
    if (walletContracts.has(contract.type)) continue;
    await storage.contractRepository.deleteContract(contract.script);
    unwatched += 1;
  }
  after = page.nextCursor;
} while (after);
if (unwatched) console.log("unwatched", unwatched, "old intent scripts");

const ARK_INFO_ATTEMPTS = 4;
const ARK_INFO_BACKOFF_MS = 200;

function causeLine(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current != null && !seen.has(current)) {
    seen.add(current);
    if (!(current instanceof Error)) {
      parts.push(String(current));
      break;
    }
    const detail = current as Error & { code?: unknown; syscall?: unknown; hostname?: unknown; url?: unknown };
    const extra = ["code", "syscall", "hostname"].flatMap((key) => {
      const value = detail[key as "code"];
      return typeof value === "string" && value ? [`${key}=${value}`] : [];
    });
    if (typeof detail.url === "string" && detail.url && !detail.message.includes(detail.url)) {
      extra.push(`url=${detail.url}`);
    }
    parts.push(extra.length ? `${current.name}: ${current.message} ${extra.join(" ")}` : `${current.name}: ${current.message}`);
    current = current.cause;
  }
  return parts.join("; cause: ");
}

async function readArkInfo() {
  let last: unknown;
  for (let attempt = 1; attempt <= ARK_INFO_ATTEMPTS; attempt++) {
    try {
      return await ark.getInfo();
    } catch (error) {
      last = error;
      console.error(`ark info attempt ${attempt}/${ARK_INFO_ATTEMPTS}: ${causeLine(error)}`);
      if (attempt < ARK_INFO_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, ARK_INFO_BACKOFF_MS * 2 ** (attempt - 1)));
      }
    }
  }
  throw last;
}

const arkInfo = await readArkInfo();
const netProfile = assertNetworkMatch(requestedNetwork, arkInfo.network);
const network = netProfile.network;
const serverMaxVtxo = arkInfo.vtxoMaxAmount;
const qMax = serverMaxVtxo > 0n && serverMaxVtxo < netProfile.qMax ? serverMaxVtxo : netProfile.qMax;
const defaultCollateralMax = netProfile.collateralMax > qMax ? qMax : netProfile.collateralMax;
const collateralMax = bigintEnv("DESK_COLLATERAL_MAX", defaultCollateralMax);
if (collateralMax < netProfile.collateralMin || collateralMax > qMax) {
  throw new Error(`DESK_COLLATERAL_MAX must be between ${netProfile.collateralMin} and ${qMax}`);
}
const quoteLimits: QuoteLimits = {
  qMax,
  collateralMin: netProfile.collateralMin,
  collateralMax,
  minTenorS,
  maxTenorS,
  allowedKinds,
  allowedSides,
  maxBuilderFeeBps,
};
const deprecatedSigners = (arkInfo.deprecatedSigners ?? []).map((item) => ({
  pubkey: item.pubkey,
  cutoffDate: item.cutoffDate.toString(),
}));
const wallet = await Wallet.create({
  identity,
  arkProvider: ark,
  indexerProvider: indexer,
  storage: {
    walletRepository: storage.walletRepository,
    contractRepository: storage.contractRepository,
    intentRepository: storage.intentRepository,
  },
});
const contractManager = await wallet.getContractManager();
contractManager.setVtxoSyncMaxAge(60_000);
const client = await arkade.Arkade.connect({
  arkade: ark,
  indexer,
  emulator: new RestEmulatorProvider(emulatorUrl),
  identity,
  contractManager,
  network,
});
if (!client.emulatorKey) throw new Error("emulator key missing");
await assertServerExit(arkUrl, netProfile.exit);

const deskPk = await identity.xOnlyPublicKey();
const deskPkHex = bytesToHex(deskPk);
const deskScript: DefaultVtxo.Script = payoutVtxo(deskPk, client.serverKey, netProfile.exit);
const deskScriptHex = bytesToHex(deskScript.pkScript);
const address = deskScript.address(network.hrp, client.serverKey).encode();
if (bytesToHex(wallet.offchainTapscript.pkScript) !== deskScriptHex) {
  throw new Error("desk payout script is not the SDK wallet address");
}
if (address !== await wallet.getAddress()) {
  throw new Error("desk address is not the SDK wallet address");
}
const pubkey = nostrPubkey(secret);

function backupPubkeyFromEnv(defaultKey: Uint8Array, deskKey: Uint8Array, isMainnet: boolean): string {
  const raw = process.env.BACKUP_EMULATOR_PUBKEY?.trim().toLowerCase();
  const primaryHex = bytesToHex(xOnly(defaultKey));
  if (isMainnet) {
    if (!raw) throw new Error("BACKUP_EMULATOR_PUBKEY is required on Bitcoin mainnet");
    if (raw === primaryHex) throw new Error("BACKUP_EMULATOR_PUBKEY must differ from primary emulator key on Bitcoin mainnet");
  }
  const hex = raw || primaryHex;
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("BACKUP_EMULATOR_PUBKEY must be 64-hex x-only");
  if (hex === bytesToHex(xOnly(deskKey))) throw new Error("BACKUP_EMULATOR_PUBKEY must not match DESK_KEY");
  if (envOraclePubkey && hex === envOraclePubkey) throw new Error("BACKUP_EMULATOR_PUBKEY must not match ORACLE_PUBKEY");
  return hex;
}
const backupPubkeyHex = backupPubkeyFromEnv(client.emulatorKey, deskPk, netProfile.isMainnet);
const executorUrl = process.env.EXECUTOR_URL?.trim() ?? netProfile.executorUrl;
let executorPromise: Promise<Executor | undefined> | null = null;
function deskExecutor(): Promise<Executor | undefined> {
  if (!executorUrl || executorUrl === "none") return Promise.resolve(undefined);
  if (!executorPromise) {
    executorPromise = Executor.connect(executorUrl, { serverKey: client.serverKey, emulatorKey: client.emulatorKey! })
      .catch(() => undefined);
  }
  return executorPromise;
}

async function delegateFilledVault(row: QuoteRow) {
  const exec = await deskExecutor();
  if (!exec) return;
  const programId = row.programId ?? OPTION_VAULT_V1_PROGRAM_ID;
  const bound = bindContracts(termsFor(row));
  const templateName = reboardVaultTemplateName(programId);
  const id = await exec.ensureTemplate(templateName, optionVaultArtifactFor(programId), reboardVaultTemplate);
  if (id) await exec.delegate(reboardVaultDelegation(id, bound));
}

let balance = 0n;
let spot: { cents: bigint; sources: string[] } | null = null;
let polling = false;

function termsFor(row: QuoteRow): Terms {
  const premium = BigInt(row.premium);
  const fee = row.builderFee ? BigInt(row.builderFee) : 0n;
  const intentPremium = fee > 0n ? (row.side === 0 ? premium - fee : premium + fee) : undefined;
  return {
    side: row.side,
    kind: row.kind,
    strike: BigInt(row.strike),
    limit: BigInt(row.limit),
    collateral: BigInt(row.collateral),
    premium,
    ...(intentPremium !== undefined ? { intentPremium } : {}),
    expiry: BigInt(row.expiry),
    deadline: BigInt(row.deadline),
    exit: BigInt(row.exit),
    writerPk: hexToBytes(row.writerPubkey),
    payoutKey: directPayoutKey(row.writerPubkey, row.writerPkScript),
    holderPk: hexToBytes(row.holderPubkey),
    holderPayoutKey: directPayoutKey(row.holderPubkey, row.holderPkScript),
    oraclePk: hexToBytes(row.oraclePubkey),
    backupPk: hexToBytes(row.backupPubkey),
    voidAfter: BigInt(row.voidAfter),
    fallbackDelay: BigInt(row.fallbackDelay),
    finalExitDelay: BigInt(row.finalExitDelay),
    programId: row.programId ?? OPTION_VAULT_V1_PROGRAM_ID,
    serverKey: client.serverKey,
    emulatorKey: client.emulatorKey!,
    hrp: netProfile.hrp,
  };
}

async function refuse(to: string, rfqId: string, reason: string) {
  await transport.publish(to, { v: 1, type: "rfq_refusal", rfq_id: rfqId, reason });
}

const holdMutex = new AsyncMutex();
const inFlightFills = new Set<string>();
const nostrLimiter = new RfqLimiter();
const httpRfqRpm = process.env.DESK_HTTP_RFQ_RPM?.trim() ? Number(process.env.DESK_HTTP_RFQ_RPM) : 120;
const httpLimiter = new RfqLimiter({
  maxPerClient: 15,
  maxGlobal: Number.isInteger(httpRfqRpm) && httpRfqRpm > 0 ? httpRfqRpm : 120,
});

function rfqHandlerCtx() {
  return {
    now: () => Math.floor(Date.now() / 1000),
    book,
    holdMutex,
    caps,
    quoteLimits,
    qMax,
    spreadBps,
    maxBuilderFeeBps,
    volOverride,
    deskPkHex,
    deskScriptHex,
    serverKey: client.serverKey,
    emulatorKey: client.emulatorKey!,
    backupPubkeyHex,
    exitDelay: Number(netProfile.exit),
    voidAfter: Number(netProfile.voidAfter),
    fallbackDelay: Number(netProfile.fallbackDelay),
    finalExitDelay: Number(netProfile.finalExitDelay),
    deskVaultPrograms,
    deskIntentPrograms,
    inFlightIds: inFlightFills,
    isDraining: () => draining,
    limiterFor: (t: "nostr" | "http") => (t === "http" ? httpLimiter : nostrLimiter),
    getOracle: () => ({ pubkey: oraclePubkey, keyMismatch: oracleKeyMismatch, spot: oracleSpot }),
    refreshOracleStatus: () => refreshOracleStatus(),
    fetchSpot: async () => {
      const tick = await spotCents();
      spot = tick;
      return tick;
    },
    fetchSurface: () => fetchSurface(),
    eligibleFloat: (minExpiryS: number) => eligibleFloatBalance(minExpiryS),
    refreshFloat,
    termsFor,
    track,
    onQuoted: (row: QuoteRow) => {
      countQuote(hour);
      if (process.env.DESK_LOG?.trim() === "debug") {
        console.log("quote", row.rfqId, `side=${row.side}`, `kind=${row.kind}`, row.premium, row.collateral, row.intentAddress);
      }
    },
  };
}

async function onRequest(message: RfqRequest, from: string) {
  const outcome = await processRfqRequest(rfqHandlerCtx(), message, from, "nostr");
  if (!outcome.ok) {
    await refuse(from, message.rfq_id, outcome.reason);
    return;
  }
  await transport.publish(from, outcome.quote);
}

async function onStatus(rfqId: string, from: string) {
  const row = book.get(rfqId);
  const message: RfqStatus = row && row.clientPubkey === from
    ? {
      v: 1,
      type: "rfq_status",
      rfq_id: rfqId,
      status: row.status,
      ...(row.fillTxid ? { txid: row.fillTxid } : {}),
      ...(row.closeTxid ? { close_txid: row.closeTxid } : {}),
    }
    : { v: 1, type: "rfq_status", rfq_id: rfqId, status: "expired" };
  await transport.publish(from, message);
}

const closeCoordinator = new CloseCoordinator();

function closeDeskCtx(): CloseDeskContext {
  return {
    now: () => Math.floor(Date.now() / 1000),
    book,
    deskSecret: secret,
    deskPkHex,
    serverKey: client.serverKey,
    emulatorKey: client.emulatorKey!,
    checkpoint: client.checkpoint,
    emulator: client.emulator!,
    closeSpreadBps,
    volOverride,
    isDraining: () => draining,
    getOracle: () => ({ pubkey: oraclePubkey, keyMismatch: oracleKeyMismatch, spot: oracleSpot }),
    refreshOracleStatus: (force) => refreshOracleStatus(force),
    fetchSpot: async (fresh) => {
      const tick = await spotCents(Date.now(), fresh ? { fresh: true } : undefined);
      spot = tick;
      return tick;
    },
    fetchSurface: () => fetchSurface(),
    termsFor,
    loadLiveVault: async (row) => {
      const bound = bindContracts(termsFor(row));
      return fetchLiveVaultPrev({
        indexer,
        vaultPkScriptHex: bytesToHex(bound.vaultPkScript),
        minValue: BigInt(row.collateral),
        preferredTxid: row.fillTxid,
      });
    },
    findCloseSpend: async (row) => {
      const bound = bindContracts(termsFor(row));
      return fetchClosedVaultTxid({
        indexer,
        vaultPkScriptHex: bytesToHex(bound.vaultPkScript),
      });
    },
    onClosed: async (row, closeTxid) => {
      ownVaults.note(row.rfqId, closeTxid);
      await ownVaults.save().catch(() => undefined);
      const pos = filledPosition(row);
      if (pos) {
        const closedPos: OptionPosition = { ...pos, closed_txid: closeTxid };
        const published = await transport.publishPosition(closedPos).then(() => true, () => false);
        if (published) announced.add(`${row.rfqId}:${closeTxid}`);
      }
      await writeJsonFile(positionsExportFile, { positions: ownVaults.positions() }).catch(() => undefined);
      await refreshFloat();
      console.log("closed", row.rfqId, closeTxid);
    },
  };
}

async function onCloseRequest(message: CloseRequest, from: string) {
  const outcome = await closeCoordinator.requestQuote(closeDeskCtx(), message, from, "nostr");
  await transport.publish(from, outcome.ok ? outcome.quote : outcome.refusal);
}

async function onCloseSubmit(message: CloseSubmit, from: string) {
  const outcome = await closeCoordinator.executeClose(closeDeskCtx(), message);
  await transport.publish(from, outcome.ok ? outcome.settled : outcome.refusal);
}

function batchHandlerCtx(): BatchHandlerContext {
  return {
    ...rfqHandlerCtx(),
    hrp: netProfile.hrp,
    trackBatch,
    onBatchQuoted: (batch, legs) => {
      for (let i = 0; i < legs.length; i += 1) countQuote(hour);
      if (process.env.DESK_LOG?.trim() === "debug") {
        console.log("batch-quote", batch.batchId, `legs=${legs.length}`, `deposit=${batch.userDeposit}`, batch.batchIntentAddress);
      }
    },
  };
}

async function onBatchRequest(message: BatchRfqRequest, from: string) {
  const outcome = await processBatchRfqRequest(batchHandlerCtx(), message, from, "nostr");
  await transport.publish(
    from,
    outcome.ok ? outcome.quote : { v: 1, type: "batch_rfq_refusal", batch_id: message.batch_id, reason: outcome.reason },
  );
}

async function onMessage({ from, message }: Incoming) {
  try {
    if (message.type === "rfq_request") await onRequest(message, from);
    else if (message.type === "rfq_status_request") await onStatus(message.rfq_id, from);
    else if (message.type === "close_request") await onCloseRequest(message, from);
    else if (message.type === "close_submit") await onCloseSubmit(message, from);
    else if (message.type === "batch_rfq_request") await onBatchRequest(message, from);
  } catch (err) {
    console.error("rfq", err);
  }
}

let oraclePubkey: string | null = envOraclePubkey;
let oracleKeyMismatch = false;
let oracleSpot: OracleLatest | null = null;
let oracleStatusAt = 0;

async function refreshOracleStatus(force = false) {
  if (!force && oraclePubkey && !oracleKeyMismatch && Date.now() - oracleStatusAt < 10_000) return;
  try {
    const body = await fetchOracleStatus(oracleUrl, AbortSignal.timeout(10_000));
    const keyInfo = parseOracleKey(body);
    if (keyInfo) {
      if (envOraclePubkey && envOraclePubkey !== keyInfo.oraclePkHex) {
        if (!oracleKeyMismatch) {
          console.error(`oracle pubkey mismatch: expected ${envOraclePubkey} got ${keyInfo.oraclePkHex}, refusing quotes`);
        }
        oracleKeyMismatch = true;
      } else {
        oracleKeyMismatch = false;
        oraclePubkey = keyInfo.oraclePkHex;
      }
    }
    const latest = parseOracleLatest(body);
    if (latest) oracleSpot = latest;
    oracleStatusAt = Date.now();
  } catch {
    // Keep previous reading; housekeeping retries.
  }
}
await refreshOracleStatus(true);
if (!oraclePubkey) {
  console.error("oracle pubkey unknown, quotes refused until oracle answers");
}

const transport = connectTransport({
  relays,
  secretKey: secret,
  onMessage,
  onInvalid: ({ from, rfqId }) => {
    if (!nostrLimiter.allow(from)) return;
    void refuse(from, rfqId, "invalid request").catch(() => undefined);
  },
});

async function recordOwnFilledVault(row: QuoteRow) {
  const position = filledPosition(row);
  if (!position) return;
  if (!ownVaults.remember(position)) return;
  try {
    await ownVaults.save();
    await writeJsonFile(positionsExportFile, { positions: ownVaults.positions() });
  } catch (err) {
    console.error("positions save", row.rfqId, err instanceof Error ? err.message : err);
  }
}

let lastSelfSettleAt = 0;
async function settleOwnVaults() {
  const now = Math.floor(Date.now() / 1000);
  if (now - lastSelfSettleAt < 10) return;
  lastSelfSettleAt = now;
  const pruned = ownVaults.prune(now);
  if (pruned > 0) {
    await ownVaults.save().catch(() => undefined);
    await writeJsonFile(positionsExportFile, { positions: ownVaults.positions() }).catch(() => undefined);
  }
  const due = duePositions(settlementPositions(ownVaults.positions()), now, ownVaults.ids(), Number(FIX_EXPIRY_LAG));
  if (!due.length) return;
  for (const pos of due) {
    try {
      const fetched = await fetchOracleFixing(oracleUrl, pos.expiry, pos.oraclePkHex, AbortSignal.timeout(8_000));
      if (!fetched.fixing) continue;
      const terms = watchTermsFor(pos, client.serverKey, client.emulatorKey!, netProfile.hrp);
      if (bindContracts(terms).vaultAddress !== pos.vaultAddress) continue;
      const outcome = await settleOptionQuote({
        chain: client.indexer!,
        serverKey: client.serverKey,
        emulatorKey: client.emulatorKey!,
        emulator: client.emulator!,
        checkpoint: client.checkpoint,
        fillTxid: pos.fillTxid,
        terms,
        fixing: fetched.fixing,
        now,
      });
      if (outcome.result === "settled") {
        ownVaults.note(pos.id, outcome.txid);
        await ownVaults.save().catch(() => undefined);
        console.log("self-settled", pos.rfqId, outcome.txid);
      }
    } catch (err) {
      console.error("self-settle", pos.rfqId, err instanceof Error ? err.message : err);
    }
  }
}

function filledPosition(row: QuoteRow): OptionPosition | null {
  if ((row.status !== "filled" && row.status !== "closed") || !row.fillTxid) return null;
  return parsePosition({
    v: 1,
    type: "option_position",
    program_id: row.programId ?? OPTION_VAULT_V1_PROGRAM_ID,
    rfq_id: row.rfqId,
    pair: PAIR,
    side: row.side,
    kind: row.kind,
    collateral: row.collateral,
    premium: row.premium,
    strike: row.strike,
    limit: row.limit,
    expiry: row.expiry,
    exit: row.exit,
    writer_pubkey: row.writerPubkey,
    writer_pk_script: row.writerPkScript,
    holder_pubkey: row.holderPubkey,
    holder_pk_script: row.holderPkScript,
    oracle_pubkey: row.oraclePubkey,
    backup_pubkey: row.backupPubkey,
    void_after: row.voidAfter,
    fallback_delay: row.fallbackDelay,
    final_exit_delay: row.finalExitDelay,
    vault_address: row.vaultAddress,
    fill_txid: row.fillTxid,
    ...(row.closeTxid ? { closed_txid: row.closeTxid } : {}),
    ...(row.batchId ? { batch_id: row.batchId } : {}),
  });
}

const announced = new Set<string>();
let announcing = false;
let announceError = "";

async function announceFilled() {
  if (announcing) return;
  announcing = true;
  try {
    for (const row of book.list()) {
      const position = filledPosition(row);
      if (!position) continue;
      const announceKey = `${position.rfq_id}:${position.closed_txid ?? ""}`;
      if (announced.has(announceKey)) continue;
      await transport.publishPosition(position);
      announced.add(announceKey);
    }
    announceError = "";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message !== announceError) {
      announceError = message;
      console.error("announce", message);
    }
  } finally {
    announcing = false;
  }
}

type FloatCoin = { txid: string; vout: number; value: number; expiresAt?: Date };

const quoteByScript = new Map<string, string>();
const batchByScript = new Map<string, string>();
const deskCoins = new Map<string, FloatCoin>();
const shortLogged = new Set<string>();
const queued = new Set<string>();
const queuedBatches = new Set<string>();
let filling = false;

function recount() {
  balance = [...deskCoins.values()].reduce((sum, coin) => sum + BigInt(coin.value), 0n);
  if (balance > 0n) shortLogged.clear();
}

function eligibleFloatBalance(minExpiryS: number): bigint {
  let sum = 0n;
  for (const coin of deskCoins.values()) {
    if (coinOutlives(coin, minExpiryS)) sum += BigInt(coin.value);
  }
  return sum;
}

async function maintainWallet() {
  try {
    const maintained = await maintainDeskCoins({
      async markPending() {
        const state = (await storage.walletRepository.getWalletState()) ?? {};
        await storage.walletRepository.saveWalletState({
          ...state,
          settings: { ...state.settings, hasPendingTx: true },
        });
      },
      finalizePendingTxs: () => wallet.finalizePendingTxs(),
      refreshCoins: () => contractManager.refreshVtxos({ after: 0 }),
      async recoverVtxos() {
        return (await wallet.getVtxoManager()).recoverVtxos();
      },
      async renewVtxos() {
        return (await wallet.getVtxoManager()).renewVtxos();
      },
    });
    console.log(
      "wallet",
      `finalized=${maintained.finalized.join(",") || "-"}`,
      `pending=${maintained.pending.join(",") || "-"}`,
      `recovered=${maintained.recovered ?? "-"}`,
      `renewed=${maintained.renewed ?? "-"}`,
    );
  } catch (err) {
    console.error("wallet", err instanceof Error ? err.message : err);
  }
}

async function refreshFloat() {
  if (!client.indexer) return;
  try {
    const done = await finalizeDeskSpends({
      ark,
      indexer,
      identity,
      deskScript,
      reconcileSpent: (outpoints) => contractManager.refreshOutpoints(outpoints),
    });
    const pending = await pendingOutpoints(indexer, deskScript);
    if (done.length || pending.size) {
      console.log("finalized", done.join(",") || "-", "pending", pending.size);
    }
  } catch (err) {
    console.error("finalize", err instanceof Error ? err.message : err);
  }
  try {
    const page = await indexer.getVtxos({ scripts: [deskScriptHex], spendableOnly: true });
    deskCoins.clear();
    for (const coin of page.vtxos ?? []) {
      if ((coin.assets ?? []).length > 0) continue;
      deskCoins.set(`${coin.txid}:${coin.vout}`, {
        txid: coin.txid,
        vout: coin.vout,
        value: coin.value,
        expiresAt: coin.expiresAt,
      });
    }
    recount();
  } catch (err) {
    console.error("float", err instanceof Error ? err.message : err);
  }
}

function rememberDesk(event: { type: string; vtxos: Array<FloatCoin & { assets?: readonly unknown[] }> }) {
  if (event.type === "vtxo_received") {
    for (const coin of event.vtxos) {
      if ((coin.assets ?? []).length > 0) continue;
      deskCoins.set(`${coin.txid}:${coin.vout}`, coin);
    }
  } else if (event.type === "vtxo_spent") {
    for (const coin of event.vtxos) deskCoins.delete(`${coin.txid}:${coin.vout}`);
  }
  recount();
}

function tracked(rfqId: string): boolean {
  for (const id of quoteByScript.values()) if (id === rfqId) return true;
  return false;
}

async function forgetScript(rfqId: string) {
  for (const [script, id] of quoteByScript) {
    if (id !== rfqId) continue;
    quoteByScript.delete(script);
    try {
      await contractManager.deleteContract(script);
    } catch (err) {
      console.error("unwatch", rfqId, err instanceof Error ? err.message : err);
    }
  }
}

async function track(row: QuoteRow) {
  const bound = bindContracts(termsFor(row));
  const intent = client.contract(intentProgram(), bound.intent);
  const script = bytesToHex(intent.pkScript);
  if (quoteByScript.get(script) === row.rfqId) return;
  await intent.register({ label: row.rfqId });
  quoteByScript.set(script, row.rfqId);
}

function batchTracked(batchId: string): boolean {
  for (const id of batchByScript.values()) if (id === batchId) return true;
  return false;
}

async function forgetBatchScript(batchId: string) {
  for (const [script, id] of batchByScript) {
    if (id !== batchId) continue;
    batchByScript.delete(script);
    try {
      await contractManager.deleteContract(script);
    } catch (err) {
      console.error("unwatch batch", batchId, err instanceof Error ? err.message : err);
    }
  }
}

async function trackBatch(batch: BatchRow, legs: readonly QuoteRow[]) {
  const boundBatch = bindBatchIntent({
    userPk: hexToBytes(batch.userPubkey),
    userPkScript: hexToBytes(batch.userPkScript),
    userDeposit: BigInt(batch.userDeposit),
    userPayout: BigInt(batch.userPayout),
    legs: legs.map((row) => ({
      vaultPkScript: bindContracts(termsFor(row)).vaultPkScript,
      collateral: BigInt(row.collateral),
    })),
    deadline: BigInt(batch.deadline),
    exit: BigInt(batch.exit),
    serverKey: client.serverKey,
    emulatorKey: client.emulatorKey!,
    hrp: netProfile.hrp,
  });
  const intent = client.contract(batchIntentProgram(), boundBatch.intent);
  const script = bytesToHex(intent.pkScript);
  if (batchByScript.get(script) === batch.batchId) return;
  await intent.register({ label: `batch:${batch.batchId}` });
  batchByScript.set(script, batch.batchId);
}

function queueBatchFill(batchId: string) {
  queuedBatches.add(batchId);
  void pump();
}

async function checkBatchFill(legs: readonly QuoteRow[], now: number): Promise<OptionFillVerdict> {
  await refreshOracleStatus(true);
  if (oracleKeyMismatch) return "decline";
  let tick;
  try {
    tick = await spotCents(Date.now(), { fresh: true });
    spot = tick;
  } catch {
    return "retry";
  }
  const priced = optionSpot({ oracle: oracleSpot, exchangeCents: tick.cents, now });
  if (!priced.ok) return priced.reason === "price basis" ? "decline" : "retry";
  let points: Awaited<ReturnType<typeof fetchSurface>> = [];
  if (volOverride == null) {
    try {
      points = await fetchSurface();
    } catch {
      return "retry";
    }
  }
  const legInputs = [];
  for (const row of legs) {
    const vol = resolveVolForKind({
      kind: row.kind,
      side: row.side,
      strikeCents: Number(row.strike),
      limitCents: Number(row.limit),
      expiry: row.expiry,
      now,
      points,
      volOverride,
    });
    if (vol == null) return "retry";
    legInputs.push({
      kind: row.kind,
      side: row.side,
      strikeCents: Number(row.strike),
      limitCents: Number(row.limit),
      expiry: row.expiry,
      collateral: BigInt(row.collateral),
      premium: BigInt(row.premium),
      vol,
    });
  }
  return batchFillAllowed({
    legs: legInputs,
    oracleCents: priced.cents,
    exchangeCents: tick.cents,
    now,
  }) ? "allow" : "decline";
}

function queueFill(rfqId: string) {
  queued.add(rfqId);
  void pump();
}

async function checkOptionFill(row: QuoteRow, now: number): Promise<OptionFillVerdict> {
  await refreshOracleStatus(true);
  if (oracleKeyMismatch) return "decline";
  let tick;
  try {
    tick = await spotCents(Date.now(), { fresh: true });
    spot = tick;
  } catch {
    return "retry";
  }
  const priced = optionSpot({ oracle: oracleSpot, exchangeCents: tick.cents, now });
  if (!priced.ok) return priced.reason === "price basis" ? "decline" : "retry";
  let points: Awaited<ReturnType<typeof fetchSurface>> = [];
  if (volOverride == null) {
    try {
      points = await fetchSurface();
    } catch {
      return "retry";
    }
  }
  const vol = resolveVolForKind({
    kind: row.kind,
    side: row.side,
    strikeCents: Number(row.strike),
    limitCents: Number(row.limit),
    expiry: row.expiry,
    now,
    points,
    volOverride,
  });
  if (vol == null) return "retry";
  const { spotCents: evalSpot } = adverseOptionSpotAndFair({
    kind: row.kind,
    side: row.side,
    oracleCents: priced.cents,
    exchangeCents: tick.cents,
    strikeCents: Number(row.strike),
    limitCents: Number(row.limit),
    years: Math.max(row.expiry - now, 1) / YEAR,
    vol,
  });
  return optionFillAllowed({
    kind: row.kind,
    side: row.side,
    spotCents: Number(evalSpot),
    strikeCents: Number(row.strike),
    limitCents: Number(row.limit),
    expiry: row.expiry,
    now,
    vol,
    collateral: BigInt(row.collateral),
    premium: BigInt(row.premium),
  }) ? "allow" : "decline";
}

async function pump() {
  if (filling) return;
  filling = true;
  try {
    while (queued.size) {
      const rfqId = queued.values().next().value;
      if (!rfqId) break;
      queued.delete(rfqId);
      const row = book.get(rfqId);
      if (!row) continue;
      const unsettled = row.status === "open" || (row.status === "filled" && !row.fillTxid);
      if (!unsettled) continue;
      const now = Math.floor(Date.now() / 1000);
      let reservedInFlight = false;
      try {
        const outcome = await fillQuote({
          client,
          termsFor,
          deskScript,
          row,
          now,
          float: [...deskCoins.values()],
          ark,
          checkFill: async (candidate, checkNow) => {
            // B1 fill-time exposure cap enforcement under holdMutex (since unfunded quotes do not reserve caps).
            const allowedCap = await holdMutex.run(() => {
              if (!book.fitsCaps([candidate], caps, checkNow, inFlightFills)) return false;
              inFlightFills.add(candidate.rfqId);
              reservedInFlight = true;
              return true;
            });
            if (!allowedCap) return "decline";
            return checkOptionFill(candidate, checkNow);
          },
        });
        if (outcome.result === "filled") {
          const fresh = row.status !== "filled";
          for (const coin of outcome.spent ?? []) deskCoins.delete(`${coin.txid}:${coin.vout}`);
          recount();
          book.mark(row.rfqId, "filled", outcome.txid);
          await forgetScript(row.rfqId);
          try {
            await book.save();
          } catch (err) {
            console.error("book save", row.rfqId, err instanceof Error ? err.message : err);
            const stuck = book.get(row.rfqId);
            if (stuck) delete stuck.fillTxid;
          }
          if (fresh) countFill(hour, BigInt(row.premium), BigInt(row.collateral));
          console.log("filled", row.rfqId, outcome.txid ?? "");
          await recordOwnFilledVault(row);
          void delegateFilledVault(row);
          void announceFilled();
          await refreshFloat();
        } else if (outcome.result === "expired" || outcome.result === "declined") {
          book.mark(row.rfqId, "expired");
          await forgetScript(row.rfqId);
          await book.save();
          if (outcome.result === "declined") console.log("declined", row.rfqId, outcome.reason ?? "");
        } else if (outcome.result === "short") {
          if (!shortLogged.has(row.rfqId)) {
            shortLogged.add(row.rfqId);
            console.error("float short", row.rfqId, "have", balance.toString(), "need", outlay(row).toString());
          }
        }
      } catch (err) {
        console.error("fill", row.rfqId, err instanceof Error ? err.message : err);
      } finally {
        if (reservedInFlight) inFlightFills.delete(row.rfqId);
      }
    }
    while (queuedBatches.size) {
      const batchId = queuedBatches.values().next().value;
      if (!batchId) break;
      queuedBatches.delete(batchId);
      const batch = book.getBatch(batchId);
      if (!batch) continue;
      const unsettled = batch.status === "open" || (batch.status === "filled" && !batch.fillTxid);
      if (!unsettled) continue;
      const legs = batch.legIds.map((id) => book.get(id)).filter((r): r is QuoteRow => Boolean(r));
      if (legs.length !== batch.legIds.length) continue;
      const now = Math.floor(Date.now() / 1000);
      const reservedLegIds: string[] = [];
      try {
        const outcome = await fillBatchQuote({
          client,
          termsFor,
          deskScript,
          batch,
          legs,
          hrp: netProfile.hrp,
          now,
          float: [...deskCoins.values()],
          ark,
          checkFill: async (_candidateBatch, candidateLegs, checkNow) => {
            const allowedCap = await holdMutex.run(() => {
              if (!book.fitsCaps(candidateLegs, caps, checkNow, inFlightFills)) return false;
              for (const l of candidateLegs) {
                inFlightFills.add(l.rfqId);
                reservedLegIds.push(l.rfqId);
              }
              return true;
            });
            if (!allowedCap) return "decline";
            return checkBatchFill(candidateLegs, checkNow);
          },
        });
        if (outcome.result === "filled") {
          const needsCount = batch.status !== "filled" || !batch.fillTxid;
          for (const coin of outcome.spent ?? []) deskCoins.delete(`${coin.txid}:${coin.vout}`);
          recount();
          book.markBatch(batch.batchId, "filled", outcome.txid);
          await forgetBatchScript(batch.batchId);
          let saved = true;
          try {
            await book.save();
          } catch (err) {
            saved = false;
            console.error("batch book save", batch.batchId, err instanceof Error ? err.message : err);
            const stuckBatch = book.getBatch(batch.batchId);
            if (stuckBatch) delete stuckBatch.fillTxid;
            for (const leg of legs) {
              const stuckLeg = book.get(leg.rfqId);
              if (stuckLeg) delete stuckLeg.fillTxid;
            }
          }
          for (const leg of legs) {
            if (needsCount && saved) countFill(hour, BigInt(leg.premium), BigInt(leg.collateral));
            await recordOwnFilledVault(leg);
            void delegateFilledVault(leg);
          }
          console.log("batch-filled", batch.batchId, outcome.txid);
          void announceFilled();
          await refreshFloat();
        } else if (outcome.result === "expired" || outcome.result === "declined") {
          book.markBatch(batch.batchId, "expired");
          await forgetBatchScript(batch.batchId);
          await book.save();
          if (outcome.result === "declined") console.log("batch-declined", batch.batchId, outcome.reason ?? "");
        } else if (outcome.result === "short") {
          if (!shortLogged.has(batch.batchId)) {
            shortLogged.add(batch.batchId);
            console.error("batch float short", batch.batchId);
          }
        }
      } catch (err) {
        console.error("batch fill", batch.batchId, err instanceof Error ? err.message : err);
      } finally {
        for (const id of reservedLegIds) inFlightFills.delete(id);
      }
    }
  } finally {
    filling = false;
    if (queued.size || queuedBatches.size) void pump();
  }
}

async function housekeeping() {
  if (polling) return;
  polling = true;
  try {
    const hadOracle = Boolean(oraclePubkey);
    if (!hadOracle || Date.now() - oracleStatusAt >= 20_000) {
      await refreshOracleStatus(!hadOracle);
      if (!hadOracle && oraclePubkey) {
        console.log(`oracle ${oraclePubkey}, quotes enabled`);
      }
    }
    if (!filling) await refreshFloat();
    try {
      spot = await spotCents();
    } catch (err) {
      console.error("spot", err instanceof Error ? err.message : err);
    }
    let dropped = 0;
    for (const row of book.list()) {
      if (row.batchId) continue;
      const unsettled = row.status === "open" || (row.status === "filled" && !row.fillTxid);
      if (!unsettled) continue;
      if (!hasOracle(row)) {
        row.status = "expired";
        await forgetScript(row.rfqId);
        dropped += 1;
        continue;
      }
      if (!tracked(row.rfqId)) {
        try {
          await track(row);
        } catch (err) {
          console.error("register", row.rfqId, err instanceof Error ? err.message : err);
          continue;
        }
      }
      queueFill(row.rfqId);
    }
    for (const batch of book.listBatches()) {
      const unsettled = batch.status === "open" || (batch.status === "filled" && !batch.fillTxid);
      if (!unsettled) continue;
      const legs = batch.legIds.map((id) => book.get(id)).filter((r): r is QuoteRow => Boolean(r));
      if (legs.length !== batch.legIds.length) continue;
      if (!batchTracked(batch.batchId)) {
        try {
          await trackBatch(batch, legs);
        } catch (err) {
          console.error("register batch", batch.batchId, err instanceof Error ? err.message : err);
          continue;
        }
      }
      queueBatchFill(batch.batchId);
    }
    const finished = book.prune(Math.floor(Date.now() / 1000));
    for (const row of finished) {
      await forgetScript(row.rfqId);
      announced.delete(`${row.rfqId}:`);
      if (row.closeTxid) announced.delete(`${row.rfqId}:${row.closeTxid}`);
      shortLogged.delete(row.rfqId);
    }
    // Never evict keys for rows still retained in `book`, avoiding infinite republish loops above 5,000 rows.
    const maxAnnounced = Math.max(5_000, book.list().length * 2 + 1_000);
    if (announced.size > maxAnnounced) {
      const liveIds = new Set(book.list().map((r) => r.rfqId));
      for (const key of announced) {
        if (announced.size <= maxAnnounced) break;
        const rfqId = key.slice(0, key.indexOf(":"));
        if (!liveIds.has(rfqId)) announced.delete(key);
      }
    }
    if (dropped || finished.length) {
      await book.save();
      if (dropped) console.log("dropped", dropped, "legacy quotes with no oracle key");
      if (finished.length) console.log("dropped", finished.length, "finished quotes");
    }
    await announceFilled();
    await settleOwnVaults();
    if (poolManager) {
      try {
        await poolManager.maintain();
      } catch (err) {
        console.error("pools", err instanceof Error ? err.message : err);
      }
    }
  } finally {
    polling = false;
  }
}

async function fetchDeskHashprice(): Promise<NetworkHashprice | null> {
  const spotNum = spot ? Number(spot.cents) : oracleSpot ? Number(oracleSpot.cents) : null;
  try {
    const res = await fetch(`${oracleUrl}/api/hashprice`, { signal: AbortSignal.timeout(6_000) });
    if (res.ok) {
      const body = (await res.json()) as NetworkHashprice;
      if (body && typeof body.satsPerPhDay === "number" && body.satsPerPhDay > 0) {
        return spotNum && !body.btcSpotCents
          ? { ...body, btcSpotCents: spotNum, usdPerPhDay: Number(((body.satsPerPhDay / 1e8) * (spotNum / 100)).toFixed(2)) }
          : body;
      }
    }
  } catch {
    // Fallback to direct mainnet difficulty fetch.
  }
  try {
    return await fetchNetworkHashprice({
      apiUrl: process.env.HASHPRICE_API_URL?.trim() || undefined,
      spotCents: spotNum,
    });
  } catch {
    return null;
  }
}

const poolManager = poolsEnabled
  ? new PoolManager({
      dataDir,
      network: netProfile.id,
      hrp: netProfile.hrp,
      exit: netProfile.exit,
      deskPubkey: pubkey,
      deskSecret: secret,
      serverKey: client.serverKey,
      tenors: poolTenors.length ? poolTenors : [30, 90],
      maxUnitsPerOrder: poolMaxUnits,
      ...(process.env.DESK_HASHPRICE_SPREAD_BPS?.trim()
        ? { spreadBps: Number(process.env.DESK_HASHPRICE_SPREAD_BPS) }
        : {}),
      getOraclePubkey: () => oraclePubkey,
      getSpotCents: () => (spot ? Number(spot.cents) : oracleSpot ? Number(oracleSpot.cents) : null),
      getHashprice: fetchDeskHashprice,
      registerAttestationRange: oracleAdmin
        ? async (startBlock: number, endBlock: number) => {
            const res = await fetch(`${oracleUrl}/api/hashprice/ranges`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${oracleAdmin}`,
              },
              body: JSON.stringify({ startBlock, endBlock }),
              signal: AbortSignal.timeout(8_000),
            });
            if (!res.ok) throw new Error(`oracle register range ${res.status}`);
          }
        : undefined,
      isDraining: () => draining,
      chain: createArkadePoolAdapter({
        wallet,
        client,
        ark,
        indexer,
        emulator: client.emulator!,
        checkpoint: client.checkpoint,
        identity,
        deskSecret: secret,
        deskAddress: address,
        deskScript,
        hrp: netProfile.hrp,
        exit: netProfile.exit,
        announcePool: (ann) => transport.publishHashpricePool(ann),
        getExecutor: deskExecutor,
      }),
    })
  : null;
if (poolManager) await poolManager.open();

function queueOpenFills() {
  for (const row of book.list()) {
    if (row.batchId) continue;
    if (row.status === "open" || (row.status === "filled" && !row.fillTxid)) queueFill(row.rfqId);
  }
  for (const batch of book.listBatches()) {
    if (batch.status === "open" || (batch.status === "filled" && !batch.fillTxid)) queueBatchFill(batch.batchId);
  }
}

contractManager.onContractEvent((event) => {
  if (event.type !== "vtxo_received" && event.type !== "vtxo_spent") return;
  if (event.contractScript === deskScriptHex) {
    rememberDesk(event);
    queueOpenFills();
    return;
  }
  const rfqId = quoteByScript.get(event.contractScript);
  if (rfqId) queueFill(rfqId);
  const batchId = batchByScript.get(event.contractScript);
  if (batchId) queueBatchFill(batchId);
});
await maintainWallet();
await refreshFloat();
await contractManager.watchScript(deskScriptHex, { label: "desk" });

function quoteView(row: QuoteRow) {
  return {
    rfqId: row.rfqId,
    status: row.status,
    side: row.side,
    kind: row.kind,
    collateral: row.collateral,
    premium: row.premium,
    strike: row.strike,
    limit: row.limit,
    expiry: row.expiry,
    deadline: row.deadline,
    intentAddress: row.intentAddress,
    vaultAddress: row.vaultAddress,
    fillTxid: row.fillTxid ?? null,
  };
}

const QUOTE_PAGE = 50;

function statusBody() {
  const now = Math.floor(Date.now() / 1000);
  const page = pageQuotes(book.list(), { filter: "live", now, offset: 0, limit: QUOTE_PAGE });
  return JSON.stringify({
    commit: revision(),
    network: netProfile.id,
    draining,
    exit: Number(netProfile.exit),
    collateralMin: netProfile.collateralMin.toString(),
    collateralMax: collateralMax.toString(),
    qMax: qMax.toString(),
    allowedKinds,
    allowedSides,
    spreadBps,
    deprecatedSigners,
    pubkey,
    address,
    balance: balance.toString(),
    oraclePubkey,
    spotCents: spot ? spot.cents.toString() : null,
    spotSources: spot?.sources ?? [],
    oracleSpotCents: oracleSpot ? oracleSpot.cents.toString() : null,
    oracleSpotAt: oracleSpot?.time ?? null,
    pricing: volOverride != null
      ? { source: "override", vol: volOverride }
      : { source: "deribit", ...surfaceStatus() },
    quoteCounts: quoteCounts(book.list(), now),
    quotes: page.quotes.map(quoteView),
    quotePage: { status: "live", total: page.total, limit: page.limit, offset: page.offset },
    pools: { enabled: Boolean(poolManager), deployed: poolManager ? poolManager.listDeployed().length : 0 },
  });
}

async function tiersBody(params: URLSearchParams): Promise<{ status: number; body: string }> {
  const rawCol = params.get("collateral") ?? "100000000";
  const rawDays = params.get("days") ?? "30";
  if (!/^[1-9][0-9]*$/.test(rawCol) || !/^[1-9][0-9]*$/.test(rawDays)) {
    return { status: 400, body: JSON.stringify({ error: "invalid collateral or days" }) };
  }
  const collateral = BigInt(rawCol);
  const days = Math.min(180, Math.max(1, Number(rawDays)));
  if (collateral < netProfile.collateralMin || collateral > collateralMax) {
    return { status: 400, body: JSON.stringify({ error: "collateral out of range" }) };
  }
  const now = Math.floor(Date.now() / 1000);
  const spotRef = spot?.cents ?? oracleSpot?.cents;
  if (!spotRef || spotRef <= 0n) {
    return { status: 503, body: JSON.stringify({ error: "spot unavailable" }) };
  }
  let vol = volOverride;
  if (vol == null) {
    try {
      const points = await fetchSurface();
      vol = optionVol({
        points,
        strikeUsd: (Number(spotRef) * 1.15) / 100,
        expiry: now + days * 86_400,
        call: true,
        now,
      });
    } catch {
      return { status: 503, body: JSON.stringify({ error: "deribit unavailable" }) };
    }
  }
  if (vol == null) {
    return { status: 503, body: JSON.stringify({ error: "vol unavailable" }) };
  }
  const tiers = coveredCallTiers({
    spotCents: Number(spotRef),
    collateral,
    days,
    vol,
    spreadBps,
  }).map((t) => ({
    ...t,
    fairSats: t.fairSats.toString(),
    premiumSats: t.premiumSats.toString(),
    discountPct: Number(t.discountPct.toFixed(3)),
    annualizedPct: Number(t.annualizedPct.toFixed(2)),
  }));
  return {
    status: 200,
    body: JSON.stringify({
      product: "Bitcoin Discount Certificate / Covered Call",
      collateral: collateral.toString(),
      days,
      spotCents: spotRef.toString(),
      vol: Number(vol.toFixed(4)),
      tiers,
    }),
  };
}

function quotesBody(params: URLSearchParams): { status: number; body: string } {
  const raw = params.get("status") ?? "live";
  const filter = raw === "live" || raw === "open" || raw === "filled" || raw === "expired" || raw === "closed" || raw === "all"
    ? raw as QuoteFilter
    : undefined;
  if (!filter) return { status: 400, body: JSON.stringify({ error: "status must be live, open, filled, expired, closed, or all" }) };
  const offset = queryCount(params.get("offset"), 0, 1_000_000);
  const limit = queryCount(params.get("limit"), QUOTE_PAGE, 100);
  const now = Math.floor(Date.now() / 1000);
  const page = pageQuotes(book.list(), { filter, now, offset, limit });
  return {
    status: 200,
    body: JSON.stringify({
      status: filter,
      total: page.total,
      limit: page.limit,
      offset: page.offset,
      quotes: page.quotes.map(quoteView),
    }),
  };
}

function queryCount(value: string | null, fallback: number, max: number): number {
  if (value == null || value === "") return fallback;
  if (!/^\d+$/.test(value)) return fallback;
  return Math.min(max, Number(value));
}

function deskAuthorized(header: string | undefined): boolean {
  if (!deskAdmin) return false;
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const left = createHash("sha256").update(presented).digest();
  const right = createHash("sha256").update(deskAdmin).digest();
  return timingSafeEqual(left, right);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 4096): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) reject(new Error("json"));
        else resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("json"));
      }
    });
    req.on("error", reject);
  });
}

async function getLiveVaultCoin(row: QuoteRow, nowS: number): Promise<VaultCoinView | null> {
  const bound = bindContracts(termsFor(row));
  const scriptHex = bytesToHex(bound.vaultPkScript);
  const page = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true });
  const coins = (page.vtxos ?? []).filter((c) => !c.isSpent && !c.spentBy && !c.isUnrolled);
  const coin = (row.fillTxid ? coins.find((c) => c.txid === row.fillTxid) : undefined) ?? coins[0];
  if (!coin) return null;
  const expiresAt = coin.expiresAt instanceof Date
    ? Math.floor(coin.expiresAt.getTime() / 1000)
    : typeof coin.expiresAt === "number" && Number.isFinite(coin.expiresAt)
      ? Math.floor(coin.expiresAt)
      : null;
  return {
    txid: coin.txid,
    vout: coin.vout,
    value: String(coin.value),
    expiresAt,
    inRenewalWindow: expiresAt !== null && expiresAt - nowS <= renewalWindowS,
  };
}

const handleDeskApi = createDeskApiHandler({
  renewalWindowS,
  getInfo: () => {
    const nowS = Math.floor(Date.now() / 1000);
    const oracleAgeS = oracleSpot ? Math.max(0, nowS - oracleSpot.time) : null;
    return {
      network: netProfile.id,
      hrp: netProfile.hrp,
      deskPubkey: pubkey,
      oraclePubkey,
      backupPubkey: backupPubkeyHex,
      serverKey: bytesToHex(client.serverKey),
      emulatorKey: bytesToHex(client.emulatorKey!),
      executorUrl: executorUrl && executorUrl !== "none" ? executorUrl : null,
      arkUrl,
      relays,
      allowedKinds,
      allowedSides,
      limits: {
        collateralMin: netProfile.collateralMin.toString(),
        collateralMax: collateralMax.toString(),
        qMax: qMax.toString(),
        minTenorS,
        maxTenorS,
      },
      spreadBps,
      closeSpreadBps,
      maxBuilderFeeBps,
      supportedPrograms: {
        vault: deskVaultPrograms,
        intent: deskIntentPrograms,
      },
      renewalWindowS,
      draining,
      oracleStale: oracleKeyMismatch || oracleAgeS === null || oracleAgeS > 90,
      spotCents: spot ? spot.cents.toString() : oracleSpot ? oracleSpot.cents.toString() : null,
    };
  },
  getChainInputs: async () => {
    let spotRef = spot?.cents ?? oracleSpot?.cents;
    if (!spotRef || spotRef <= 0n) {
      try {
        const tick = await spotCents();
        spot = tick;
        spotRef = tick.cents;
      } catch {
        return { ok: false, status: 503, error: "spot unavailable" };
      }
    }
    let points: Awaited<ReturnType<typeof fetchSurface>> = [];
    if (volOverride == null) {
      try {
        points = await fetchSurface();
      } catch {
        return { ok: false, status: 503, error: "deribit unavailable" };
      }
    }
    return {
      ok: true,
      spotCents: Number(spotRef),
      points,
      spreadBps,
      volOverride,
      minTenorS,
      maxTenorS,
    };
  },
  fetchOraclePrices: async (query) => {
    try {
      const upstream = await fetch(`${oracleUrl}/api/prices?${query}`, { signal: AbortSignal.timeout(8_000) });
      const text = await upstream.text();
      return { status: upstream.ok ? 200 : 502, body: upstream.ok ? JSON.parse(text || "{}") : { error: "oracle" } };
    } catch {
      return { status: 502, body: { error: "oracle" } };
    }
  },
  fetchOracleFixing: async (expiry) => {
    try {
      const upstream = await fetch(`${oracleUrl}/api/fixing?expiry=${expiry}`, { signal: AbortSignal.timeout(8_000) });
      const text = await upstream.text();
      return { status: upstream.status, body: text ? JSON.parse(text) : {} };
    } catch {
      return { status: 502, body: { error: "oracle" } };
    }
  },
  rfqCtx: rfqHandlerCtx,
  getVaultCoin: getLiveVaultCoin,
  reboardPosition: async (row) => {
    const out = await reboardOptionVault({
      client,
      terms: termsFor(row),
      fillTxid: row.fillTxid,
      signal: AbortSignal.timeout(20_000),
    });
    if (out.result === "missing") return { status: 404, body: { error: "vault coin not found" } };
    return { status: 200, body: out };
  },
  settlePosition: async (row, nowS) => {
    const fetched = await fetchOracleFixing(oracleUrl, row.expiry, row.oraclePubkey, AbortSignal.timeout(8_000));
    if (!fetched.fixing) return { status: 409, body: { result: "unfixed", error: "fixing unavailable" } };
    const out = await settleOptionQuote({
      chain: indexer,
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      emulator: client.emulator!,
      checkpoint: client.checkpoint,
      fillTxid: row.fillTxid,
      terms: termsFor(row),
      fixing: fetched.fixing,
      now: nowS,
    });
    if (out.result === "settled") {
      ownVaults.note(row.rfqId, out.txid);
      await ownVaults.save().catch(() => undefined);
      return {
        status: 200,
        body: {
          result: "settled",
          txid: out.txid,
          ...(out.price !== undefined ? { price: out.price.toString() } : {}),
          ...(out.holder !== undefined ? { holder: out.holder.toString() } : {}),
          ...(out.writer !== undefined ? { writer: out.writer.toString() } : {}),
        },
      };
    }
    return { status: 409, body: out };
  },
  refundPosition: async (row, nowS) => {
    const out = await refundOptionQuote({
      chain: indexer,
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      emulator: client.emulator!,
      checkpoint: client.checkpoint,
      fillTxid: row.fillTxid,
      terms: termsFor(row),
      now: nowS,
    });
    if (out.result === "refunded") {
      return {
        status: 200,
        body: {
          result: "refunded",
          txid: out.txid,
          holder: out.holder.toString(),
          writer: out.writer.toString(),
        },
      };
    }
    return { status: 409, body: out };
  },
  onCloseRfq: async (raw, callerKey) => {
    const parsed = parseWire(raw);
    if (!parsed || parsed.type !== "close_request") {
      return { status: 400, body: { error: "invalid close_request" } };
    }
    const outcome = await closeCoordinator.requestQuote(closeDeskCtx(), parsed, callerKey, "http");
    return { status: outcome.ok ? 200 : outcome.httpStatus, body: outcome.ok ? outcome.quote : outcome.refusal };
  },
  onCloseExecute: async (closeId, raw) => {
    const bodyObj = raw && typeof raw === "object" && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>), v: 1, type: "close_submit", close_id: closeId }
      : null;
    const parsed = parseWire(bodyObj);
    if (!parsed || parsed.type !== "close_submit" || parsed.close_id !== closeId) {
      return { status: 400, body: { error: "invalid close_submit" } };
    }
    const outcome = await closeCoordinator.executeClose(closeDeskCtx(), parsed);
    return { status: outcome.ok ? 200 : outcome.httpStatus, body: outcome.ok ? outcome.settled : outcome.refusal };
  },
  onBatchRfq: async (raw, callerKey) => {
    const parsed = parseWire(raw);
    if (!parsed || parsed.type !== "batch_rfq_request") {
      return { status: 400, body: { error: "invalid batch_rfq_request" } };
    }
    const outcome = await processBatchRfqRequest(batchHandlerCtx(), parsed, callerKey, "http");
    return {
      status: outcome.ok ? 200 : outcome.httpStatus,
      body: outcome.ok
        ? outcome.quote
        : { v: 1, type: "batch_rfq_refusal", batch_id: parsed.batch_id, reason: outcome.reason },
    };
  },
  onBatchStatus: async (batchId) => {
    const batch = book.getBatch(batchId);
    if (!batch) return { status: 404, body: { error: "batch not found" } };
    const legs = batch.legIds
      .map((id) => book.get(id))
      .filter((r): r is QuoteRow => Boolean(r))
      .map((r) => ({
        rfq_id: r.rfqId,
        status: r.status,
        side: r.side,
        kind: r.kind,
        collateral: r.collateral,
        premium: r.premium,
        strike: r.strike,
        limit: r.limit,
        expiry: r.expiry,
        vault_address: r.vaultAddress,
        vault_program_id: r.programId ?? OPTION_VAULT_V2_PROGRAM_ID,
        fill_txid: r.fillTxid ?? null,
        close_txid: r.closeTxid ?? null,
      }));
    return {
      status: 200,
      body: {
        v: 1,
        type: "batch_rfq_status",
        batch_id: batch.batchId,
        status: batch.status,
        intent_program_id: batch.intentProgramId,
        batch_intent_address: batch.batchIntentAddress,
        user_deposit: batch.userDeposit,
        user_payout: batch.userPayout,
        deadline: batch.deadline,
        valid_until: batch.validUntil,
        fill_txid: batch.fillTxid ?? null,
        legs,
      },
    };
  },
});

const server = http.createServer((req, res) => {
  void (async () => {
    try {
      let parsed: URL;
      try {
        parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "bad request" }));
        return;
      }
      const pathname = parsed.pathname;
      if (pathname.startsWith("/v1/")) {
        const forwardedClient = String(req.headers["x-sovereign-client"] ?? "").trim();
        const callerKey = forwardedClient || `ip:${req.socket?.remoteAddress || "loopback"}`;
        const apiRes = await handleDeskApi({
          method: req.method ?? "GET",
          pathname,
          searchParams: parsed.searchParams,
          callerKey,
          isAdmin: deskAuthorized(req.headers.authorization),
          readBody: (maxBytes) => readJsonBody(req, maxBytes),
        });
        if (apiRes && !res.headersSent) {
          res.writeHead(apiRes.status, {
            "content-type": "application/json",
            "cache-control": "no-store",
            ...(apiRes.headers ?? {}),
          });
          res.end(JSON.stringify(apiRes.body));
        }
        return;
      }
      let status = 200;
      let body: string;
      if (req.method === "POST" && pathname === "/drain") {
        if (!deskAuthorized(req.headers.authorization)) {
          status = deskAdmin ? 401 : 404;
          body = JSON.stringify({ error: deskAdmin ? "unauthorized" : "disabled" });
        } else {
          const mode = parsed.searchParams.get("enabled");
          draining = mode == null ? true : mode !== "0" && mode !== "false";
          console.log(`desk drain ${draining ? "enabled" : "disabled"}`);
          body = JSON.stringify({ draining });
        }
      } else if (pathname === "/" || pathname === "/status") {
        body = statusBody();
      } else if (pathname === "/tiers") {
        const tiers = await tiersBody(parsed.searchParams);
        status = tiers.status;
        body = tiers.body;
      } else if (pathname === "/quotes") {
        const page = quotesBody(parsed.searchParams);
        status = page.status;
        body = page.body;
      } else if (req.method === "GET" && pathname === "/pools") {
        if (!poolManager) {
          status = 404;
          body = JSON.stringify({ error: "pools disabled" });
        } else {
          body = JSON.stringify(await poolManager.catalog());
        }
      } else if (req.method === "GET" && pathname === "/pools/orders") {
        if (!poolManager) {
          status = 404;
          body = JSON.stringify({ error: "pools disabled" });
        } else {
          const addr = parsed.searchParams.get("address")?.trim() ?? "";
          const isAdmin = deskAuthorized(req.headers.authorization);
          if (!addr && !isAdmin) {
            status = 400;
            body = JSON.stringify({ error: "address required" });
          } else {
            body = JSON.stringify({ orders: poolManager.listOrders(addr || undefined, { allowAll: isAdmin }) });
          }
        }
      } else if (req.method === "POST" && pathname === "/pools/quote") {
        if (!poolManager) {
          status = 404;
          body = JSON.stringify({ error: "pools disabled" });
        } else {
          try {
            const payload = await readJsonBody(req, 4096);
            const poolId = typeof payload.poolId === "string" ? payload.poolId.trim() : "";
            const rawSide = payload.side ?? payload.token;
            const side = rawSide === "long" || rawSide === "short" ? rawSide : null;
            const action = payload.action === "buy" || payload.action === "sell" ? payload.action : null;
            const rawQty = typeof payload.quantity === "number" || typeof payload.quantity === "string" ? String(payload.quantity).trim() : "";
            const userAddress = typeof payload.userAddress === "string" ? payload.userAddress.trim() : "";
            if (!poolId || !side || !action || !/^[1-9][0-9]{0,6}$/.test(rawQty) || !userAddress) {
              status = 400;
              body = JSON.stringify({ error: "invalid pool quote parameters" });
            } else {
              const resOrder = await poolManager.createOrder({
                poolId,
                side,
                action,
                quantity: BigInt(rawQty),
                userAddress,
              });
              if (resOrder.ok) {
                body = JSON.stringify({ order: resOrder.order });
              } else {
                status = resOrder.status;
                body = JSON.stringify({ error: resOrder.error });
              }
            }
          } catch (err) {
            status = 400;
            body = JSON.stringify({ error: err instanceof Error ? err.message : "bad request" });
          }
        }
      } else {
        status = 404;
        body = JSON.stringify({ error: "not found" });
      }
      if (!res.headersSent) {
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(body);
      }
    } catch (err) {
      console.error("http", err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "internal error" }));
      }
    }
  })();
});

server.listen(port, host, () => {
  console.log(`commit ${revision()}`);
  console.log(`desk ${pubkey}`);
  console.log(`address ${address}`);
  if (oraclePubkey) console.log(`oracle ${oraclePubkey}`);
  console.log(`status http://${host}:${port}/status`);
});

const timer = setInterval(() => {
  void housekeeping();
}, 2_000);
void housekeeping();

let hourEvery: ReturnType<typeof setInterval> | undefined;
function logHour() {
  console.log(hourLine(hour));
  hour = emptyHour();
}
const hourTimer = setTimeout(() => {
  logHour();
  hourEvery = setInterval(logHour, 60 * 60 * 1000);
}, msUntilNextHour());

function shutdown() {
  clearTimeout(hourTimer);
  if (hourEvery) clearInterval(hourEvery);
  if (hour.quotes || hour.filled) console.log(hourLine(hour));
  clearInterval(timer);
  contractManager.dispose();
  transport.close();
  server.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
