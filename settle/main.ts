import { readFile } from "node:fs/promises";
import http from "node:http";

import {
  arkade,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
} from "@arkade-os/sdk";

import { DEFAULT_RELAYS, VOID_AFTER } from "../protocol/constants.ts";
import { bindContracts, bindHashpricePosition, bindTokenizedPool } from "../protocol/contracts.ts";
import { hexToBytes } from "../protocol/hex.ts";
import type { OptionPosition } from "../protocol/messages.ts";
import { assertNetworkMatch, networkProfile } from "../protocol/network.ts";
import { quoteRelay, watchHashpricePools, watchPools, watchPositions } from "../protocol/nostr.ts";
import type { HashpricePositionAnnouncement, PoolAnnouncement } from "../protocol/pool.ts";
import { revision } from "../protocol/sqlite-storage.ts";
import {
  fetchHashpriceAttestation,
  fetchOracleFixing,
  fetchOracleStatus,
  parseOracleKey,
  serviceOrigin,
  type OracleFixing,
} from "./oracle.ts";
import {
  duePositions,
  isTrustedDeskSigner,
  manualPositions,
  parseDeskPubkeys,
  positionFromAnnouncement,
  settlementPositions,
  termsFor,
} from "./positions.ts";
import { Progress } from "./progress.ts";
import { refundOptionQuote, settleHashpricePosition, settleOptionQuote, settleTokenizedPool } from "./vault.ts";

/**
 * Permissionless settler for Sovereign `OptionVault` positions.
 * Watches public filled-vault announcements on Nostr, fetches the oracle's
 * signed fixing after `expiry + 60`, and settles (or voids after `voidAfter`).
 * Holds no private keys or fee wallet.
 *
 *   ORACLE_URL   oracle origin (`GET /api/status` and `GET /api/fixing`).
 *   RELAYS       default nostr.arkade.sh. Filled vaults are kind 30078.
 *   POSITIONS    optional JSON file of vaults to settle without waiting for an event.
 *   ARK_URL      default from NETWORK profile
 *   EMULATOR_URL default from NETWORK profile
 *   DATA_DIR     progress.json. Default ./data
 *   PORT         status HTTP. Default 8790
 *   HOST         default 127.0.0.1
 */

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const requestedNetwork = process.env.NETWORK?.trim();
const defaults = networkProfile(requestedNetwork);
const relayList = (process.env.RELAYS ?? DEFAULT_RELAYS.join(",")).split(",").map((item) => item.trim()).filter(Boolean);
const relay = quoteRelay(relayList);
const positionsFile = process.env.POSITIONS?.trim() || "";
const allowedDesks = parseDeskPubkeys(process.env.DESK_PUBKEYS);
const oracleUrl = serviceOrigin(required("ORACLE_URL"));
const dataDir = process.env.DATA_DIR?.trim() || "data";
const port = Number(process.env.PORT ?? "8790");
const host = process.env.HOST?.trim() || "127.0.0.1";
const arkUrl = process.env.ARK_URL?.trim() || defaults.arkUrl;
const emulatorUrl = process.env.EMULATOR_URL?.trim() || defaults.emulatorUrl;
if (!Number.isInteger(port) || port < 1) throw new Error("PORT");

const progress = await Progress.open(dataDir);
const indexer = new RestIndexerProvider(arkUrl);
const ark = new RestArkProvider(arkUrl);
const arkInfo = await ark.getInfo();
const profile = assertNetworkMatch(requestedNetwork, arkInfo.network);
const network = profile.network;
const client = await arkade.Arkade.connect({
  arkade: ark,
  indexer,
  emulator: new RestEmulatorProvider(emulatorUrl),
  network,
});
if (!client.emulatorKey || !client.emulator) throw new Error("emulator missing");

let polling = false;
let watching = 0;
let watchingPools = 0;
let oraclePkFilter: string | null = null;
const MAX_KNOWN_POOLS = 1_000;
const noted = new Set<string>();
const knownPools = new Map<string, PoolAnnouncement>();
const knownHashpricePools = new Map<string, HashpricePositionAnnouncement>();
let lastHpHeightCheckAt = 0;
let lastMainnetBlockHeight = 0;

function matchesOurOracle(oraclePkHex: string): boolean {
  if (!oraclePkFilter) return true;
  return oraclePkHex.toLowerCase() === oraclePkFilter;
}

function positionAddressValid(position: OptionPosition): boolean {
  const watch = positionFromAnnouncement(position);
  if (!watch) return false;
  try {
    const terms = termsFor(watch, client.serverKey, client.emulatorKey!, profile.hrp);
    return bindContracts(terms).vaultAddress === position.vault_address;
  } catch {
    return false;
  }
}

function poolAddressValid(pool: PoolAnnouncement): boolean {
  try {
    return bindTokenizedPool({
      kind: pool.kind,
      strike: BigInt(pool.strike),
      limit: BigInt(pool.limit),
      collateral: BigInt(pool.collateral),
      expiry: BigInt(pool.expiry),
      oraclePk: hexToBytes(pool.oracle_pubkey),
      pulseKey: hexToBytes(pool.pulse_key),
      ctrlId: pool.ctrl_id,
      longId: pool.long_id,
      shortId: pool.short_id,
      operatorExitDelay: BigInt(pool.operator_exit_delay),
      programId: pool.program_id,
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      hrp: profile.hrp,
    }).poolAddress === pool.pool_address;
  } catch {
    return false;
  }
}

function hpPoolAddressValid(pool: HashpricePositionAnnouncement): boolean {
  try {
    return bindHashpricePosition({
      startBlock: BigInt(pool.start_block),
      endBlock: BigInt(pool.end_block),
      collateral: BigInt(pool.collateral),
      strike: BigInt(pool.strike),
      oraclePk: hexToBytes(pool.oracle_pubkey),
      pulseKey: hexToBytes(pool.pulse_key),
      ctrlId: pool.ctrl_id,
      longCallId: pool.long_call_id,
      shortCallId: pool.short_call_id,
      longPutId: pool.long_put_id,
      shortPutId: pool.short_put_id,
      operatorExitDelay: BigInt(pool.operator_exit_delay),
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      hrp: profile.hrp,
    }).poolAddress === pool.pool_address;
  } catch {
    return false;
  }
}

const MAX_NOTED_KEYS = 2_000;
function once(key: string, line: string, error = false) {
  if (noted.has(key)) return;
  if (noted.size >= MAX_NOTED_KEYS) {
    const oldest = noted.values().next().value;
    if (oldest !== undefined) noted.delete(oldest);
  }
  noted.add(key);
  if (error) console.error(line);
  else console.log(line);
}

async function loadManual() {
  if (!positionsFile) return;
  let text: string;
  try {
    text = await readFile(positionsFile, "utf8");
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    once("positions-file", missing ? `positions file missing ${positionsFile}` : `positions file ${err instanceof Error ? err.message : err}`, true);
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (err) {
    once("positions-file", `positions file ${err instanceof Error ? err.message : err}`, true);
    return;
  }
  noted.delete("positions-file");
  let changed = false;
  for (const position of manualPositions(body)) {
    if (progress.remember(position)) changed = true;
  }
  if (!changed) return;
  try {
    await progress.save();
  } catch (err) {
    console.error("progress save", err instanceof Error ? err.message : err);
  }
}

function onPosition(position: OptionPosition, signerPubkey: string) {
  if (!isTrustedDeskSigner(signerPubkey, allowedDesks)) return;
  if (!matchesOurOracle(position.oracle_pubkey)) return;
  if (!positionAddressValid(position)) return;
  if (!progress.remember(position)) return;
  void progress.save().catch((err) => {
    console.error("progress save", err instanceof Error ? err.message : err);
  });
}

function onPool(pool: PoolAnnouncement, signerPubkey: string) {
  if (!isTrustedDeskSigner(signerPubkey, allowedDesks)) return;
  if (!matchesOurOracle(pool.oracle_pubkey)) return;
  if (knownPools.has(pool.pool_address) || knownPools.size >= MAX_KNOWN_POOLS) return;
  if (!poolAddressValid(pool)) return;
  knownPools.set(pool.pool_address, pool);
  watchingPools = knownPools.size + knownHashpricePools.size;
}

function onHashpricePool(pool: HashpricePositionAnnouncement, signerPubkey: string) {
  if (!isTrustedDeskSigner(signerPubkey, allowedDesks)) return;
  if (!matchesOurOracle(pool.oracle_pubkey)) return;
  if (knownHashpricePools.has(pool.pool_address) || knownHashpricePools.size >= MAX_KNOWN_POOLS) return;
  if (!hpPoolAddressValid(pool)) return;
  knownHashpricePools.set(pool.pool_address, pool);
  watchingPools = knownPools.size + knownHashpricePools.size;
}

async function tryVoid(
  position: ReturnType<typeof settlementPositions>[number],
  terms: ReturnType<typeof termsFor>,
  now: number,
): Promise<boolean> {
  const voidAfter = Number(position.voidAfter ?? VOID_AFTER);
  if (now < position.expiry + voidAfter) return false;
  try {
    const outcome = await refundOptionQuote({
      chain: client.indexer!,
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      emulator: client.emulator!,
      checkpoint: client.checkpoint,
      fillTxid: position.fillTxid,
      terms,
      now,
    });
    if (outcome.result === "refunded" || outcome.result === "spent") {
      progress.note(position.id, outcome.txid);
      try {
        await progress.save();
      } catch (err) {
        console.error("progress save", position.rfqId, err instanceof Error ? err.message : err);
      }
      console.log("voided", position.rfqId, outcome.txid);
      return true;
    }
  } catch (err) {
    console.error(`void ${position.rfqId} ${position.expiry} ${err instanceof Error ? err.message : err}`);
  }
  return false;
}

async function progressDue() {
  await loadManual();
  const now = Math.floor(Date.now() / 1000);
  if (progress.prune(now) > 0) {
    void progress.save().catch((err) => {
      console.error("progress save", err instanceof Error ? err.message : err);
    });
  }
  const positions = settlementPositions(progress.positions());
  watching = positions.length;
  const doneIds = progress.ids();
  const due = duePositions(positions, now, doneIds);
  const poolRows = [...knownPools.values()].map((pool) => ({ id: `pool:${pool.pool_address}`, expiry: pool.expiry, pool }));
  const hpPoolRows = [...knownHashpricePools.values()].filter((pool) => !doneIds.has(`hp:${pool.pool_address}`));
  watchingPools = poolRows.length + knownHashpricePools.size;
  const duePools = duePositions(poolRows, now, doneIds);
  if (!due.length && !duePools.length && !hpPoolRows.length) return;

  if (hpPoolRows.length > 0 && now - lastHpHeightCheckAt >= 30) {
    lastHpHeightCheckAt = now;
    try {
      const hpRes = await fetch(`${oracleUrl}/api/hashprice`, { signal: AbortSignal.timeout(8_000) });
      if (hpRes.ok) {
        const hpBody = (await hpRes.json()) as { blockHeight?: unknown };
        if (typeof hpBody.blockHeight === "number" && hpBody.blockHeight > lastMainnetBlockHeight) {
          lastMainnetBlockHeight = hpBody.blockHeight;
        }
      }
    } catch {
      // Retry next cycle.
    }
  }
  const dueHpPools = hpPoolRows.filter((pool) => lastMainnetBlockHeight >= pool.end_block);
  if (!due.length && !duePools.length && !dueHpPools.length) return;

  let statusBody: unknown;
  try {
    statusBody = await fetchOracleStatus(oracleUrl, AbortSignal.timeout(10_000));
  } catch (err) {
    once("oracle-fetch", `oracle ${err instanceof Error ? err.message : err}`, true);
    return;
  }
  const keyInfo = parseOracleKey(statusBody);
  if (!keyInfo) {
    once("oracle-parse", "oracle key missing from /api/status", true);
    return;
  }
  oraclePkFilter = keyInfo.oraclePkHex;
  noted.delete("oracle-fetch");

  const lag = Number(keyInfo.expiryLag);
  const fixingCache = new Map<number, { status: number; fixing: OracleFixing | null; error?: string }>();

  for (const position of due) {
    if (position.expiry + lag > now) continue;
    if (!matchesOurOracle(position.oraclePkHex)) {
      once(`oracle:${position.id}`, `skip ${position.rfqId} oracle mismatch`, true);
      continue;
    }
    const terms = termsFor(position, client.serverKey, client.emulatorKey!, profile.hrp);
    const bound = bindContracts(terms);
    if (bound.vaultAddress !== position.vaultAddress) {
      once(`addr:${position.id}`, `skip ${position.rfqId} vault address`, true);
      continue;
    }
    let fetched = fixingCache.get(position.expiry);
    if (!fetched) {
      try {
        fetched = await fetchOracleFixing(oracleUrl, position.expiry, position.oraclePkHex, AbortSignal.timeout(10_000));
      } catch (err) {
        fetched = { status: 0, fixing: null, error: err instanceof Error ? err.message : String(err) };
      }
      fixingCache.set(position.expiry, fetched);
    }
    if (!fetched.fixing) {
      if (await tryVoid(position, terms, now)) continue;
      once(`fix:${position.expiry}:${fetched.error ?? fetched.status}`, `fixing ${position.expiry} ${fetched.error ?? fetched.status}`, true);
      continue;
    }
    try {
      const outcome = await settleOptionQuote({
        chain: client.indexer!,
        serverKey: client.serverKey,
        emulatorKey: client.emulatorKey!,
        emulator: client.emulator!,
        checkpoint: client.checkpoint,
        fillTxid: position.fillTxid,
        terms,
        fixing: fetched.fixing,
        now,
      });
      if (outcome.result === "settled") {
        progress.note(position.id, outcome.txid);
        try {
          await progress.save();
        } catch (err) {
          console.error("progress save", position.rfqId, err instanceof Error ? err.message : err);
        }
        console.log("settled", position.rfqId, outcome.txid);
        continue;
      }
      if (outcome.result === "mismatch") {
        once(`mismatch:${position.id}`, `skip ${position.rfqId} oracle mismatch`, true);
        continue;
      }
      if (outcome.result === "waiting") {
        once(`wait:${position.id}:${outcome.reason}`, `waiting ${position.rfqId} ${outcome.reason}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`settle ${position.rfqId} ${position.expiry} ${message}`);
    }
  }

  for (const entry of duePools) {
    const pool = entry.pool;
    if (pool.expiry + lag > now) continue;
    if (!matchesOurOracle(pool.oracle_pubkey)) {
      once(`pool-oracle:${pool.pool_id}`, `skip pool ${pool.pool_id} oracle mismatch`, true);
      continue;
    }
    const poolTerms = {
      kind: pool.kind,
      strike: BigInt(pool.strike),
      limit: BigInt(pool.limit),
      collateral: BigInt(pool.collateral),
      expiry: BigInt(pool.expiry),
      oraclePk: hexToBytes(pool.oracle_pubkey),
      pulseKey: hexToBytes(pool.pulse_key),
      ctrlId: pool.ctrl_id,
      longId: pool.long_id,
      shortId: pool.short_id,
      operatorExitDelay: BigInt(pool.operator_exit_delay),
      programId: pool.program_id,
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      hrp: profile.hrp,
    };
    const bound = bindTokenizedPool(poolTerms);
    if (bound.poolAddress !== pool.pool_address) {
      once(`pool-addr:${pool.pool_id}`, `skip pool ${pool.pool_id} address mismatch`, true);
      continue;
    }
    let fetched = fixingCache.get(pool.expiry);
    if (!fetched) {
      try {
        fetched = await fetchOracleFixing(oracleUrl, pool.expiry, pool.oracle_pubkey, AbortSignal.timeout(10_000));
      } catch (err) {
        fetched = { status: 0, fixing: null, error: err instanceof Error ? err.message : String(err) };
      }
      fixingCache.set(pool.expiry, fetched);
    }
    if (!fetched.fixing) {
      once(`pool-fix:${pool.expiry}:${fetched.error ?? fetched.status}`, `pool fixing ${pool.expiry} ${fetched.error ?? fetched.status}`, true);
      continue;
    }
    try {
      const outcome = await settleTokenizedPool({
        chain: client.indexer!,
        emulator: client.emulator!,
        checkpoint: client.checkpoint,
        terms: poolTerms,
        fixing: fetched.fixing,
        now,
      });
      if (outcome.result === "settled") {
        progress.note(entry.id, outcome.txid);
        await progress.save().catch((err) => {
          console.error("progress save", pool.pool_id, err instanceof Error ? err.message : err);
        });
        console.log("settled pool", pool.pool_id, outcome.txid);
      } else if (outcome.result === "waiting") {
        once(`pool-wait:${pool.pool_id}:${outcome.reason}`, `waiting pool ${pool.pool_id} ${outcome.reason}`);
      }
    } catch (err) {
      console.error(`settle pool ${pool.pool_id} ${pool.expiry} ${err instanceof Error ? err.message : err}`);
    }
  }

  for (const pool of dueHpPools) {
    if (!matchesOurOracle(pool.oracle_pubkey)) {
      once(`hp-oracle:${pool.pool_id}`, `skip hashprice pool ${pool.pool_id} oracle mismatch`, true);
      continue;
    }
    const hpTerms = {
      startBlock: BigInt(pool.start_block),
      endBlock: BigInt(pool.end_block),
      collateral: BigInt(pool.collateral),
      strike: BigInt(pool.strike),
      oraclePk: hexToBytes(pool.oracle_pubkey),
      pulseKey: hexToBytes(pool.pulse_key),
      ctrlId: pool.ctrl_id,
      longCallId: pool.long_call_id,
      shortCallId: pool.short_call_id,
      longPutId: pool.long_put_id,
      shortPutId: pool.short_put_id,
      operatorExitDelay: BigInt(pool.operator_exit_delay),
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      hrp: profile.hrp,
    };
    const bound = bindHashpricePosition(hpTerms);
    if (bound.poolAddress !== pool.pool_address) {
      once(`hp-addr:${pool.pool_id}`, `skip hashprice pool ${pool.pool_id} address mismatch`, true);
      continue;
    }
    let fetched: { status: number; attestation: Awaited<ReturnType<typeof fetchHashpriceAttestation>>["attestation"]; error?: string };
    try {
      fetched = await fetchHashpriceAttestation(
        oracleUrl,
        pool.start_block,
        pool.end_block,
        pool.oracle_pubkey,
        AbortSignal.timeout(10_000),
      );
    } catch (err) {
      fetched = { status: 0, attestation: null, error: err instanceof Error ? err.message : String(err) };
    }
    if (!fetched.attestation) {
      once(`hp-att:${pool.pool_id}:${fetched.error ?? fetched.status}`, `hashprice attestation ${pool.pool_id} ${fetched.error ?? fetched.status}`, true);
      continue;
    }
    try {
      const outcome = await settleHashpricePosition({
        chain: client.indexer!,
        emulator: client.emulator!,
        checkpoint: client.checkpoint,
        terms: hpTerms,
        attestation: fetched.attestation,
      });
      if (outcome.result === "settled") {
        progress.note(`hp:${pool.pool_address}`, outcome.txid);
        await progress.save().catch((err) => {
          console.error("progress save", pool.pool_id, err instanceof Error ? err.message : err);
        });
        console.log("settled hashprice pool", pool.pool_id, outcome.txid, `${outcome.hashprice} sats/PH`);
      } else if (outcome.result === "waiting") {
        once(`hp-wait:${pool.pool_id}:${outcome.reason}`, `waiting hashprice pool ${pool.pool_id} ${outcome.reason}`);
      }
    } catch (err) {
      console.error(`settle hashprice pool ${pool.pool_id} ${err instanceof Error ? err.message : err}`);
    }
  }
}

async function tick() {
  if (polling) return;
  polling = true;
  try {
    await progressDue();
  } finally {
    polling = false;
  }
}

const server = http.createServer((req, res) => {
  let pathname: string;
  try {
    pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  } catch {
    res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "bad request" }));
    return;
  }
  if (pathname !== "/" && pathname !== "/status") {
    res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({
    commit: revision(),
    network: profile.id,
    oracle: oracleUrl,
    oraclePubkey: oraclePkFilter,
    relay,
    watching,
    watchingPools,
    settled: [...progress.ids()].length,
  }));
});

server.listen(port, host, () => {
  console.log(`commit ${revision()}`);
  console.log(`oracle ${oracleUrl}`);
  console.log(`relay ${relay}`);
  console.log(`status http://${host}:${port}/status`);
});

try {
  const statusBody = await fetchOracleStatus(oracleUrl, AbortSignal.timeout(10_000));
  const keyInfo = parseOracleKey(statusBody);
  if (keyInfo) oraclePkFilter = keyInfo.oraclePkHex;
} catch {
  // Oracle may not be up yet; progressDue refreshes the oracle key once reachable.
}

const positions = watchPositions({ relays: relayList, onPosition });
const pools = watchPools({ relays: relayList, onPool });
const hpPools = watchHashpricePools({ relays: relayList, onPool: onHashpricePool });

const timer = setInterval(() => {
  void tick();
}, 2_000);
void tick();

function shutdown() {
  clearInterval(timer);
  positions.close();
  pools.close();
  hpPools.close();
  server.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
