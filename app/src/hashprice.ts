import { ArkAddress, RestIndexerProvider } from "@arkade-os/sdk";

import { bindHashpricePosition } from "../../protocol/contracts.ts";
import {
  computeHashpriceMark,
  HASHPRICE_FORWARD_SPREAD_BPS,
  hashpriceLegPayoffs,
  hashpricePositionSpec,
  quoteHashpriceBundles,
  type HashpriceBundleSide,
  type NetworkHashprice,
  type PoolTradeAction,
} from "../../protocol/hashprice.ts";
import { bytesToHex, hexToBytes } from "../../protocol/hex.ts";
import { heldAssetAmount } from "../../protocol/pool.ts";
import { CONFIG } from "./config.ts";
import { ACTIVE_ARK_URL, ACTIVE_PROFILE } from "./fund.ts";

export const HASHRATE_SIZES = [1, 10, 50, 100];
export const HASHPRICE_TENORS = [30, 90];

export type ClientPoolQuote = {
  fairLong: string;
  fairShort: string;
  longBid: string;
  longAsk: string;
  shortBid: string;
  shortAsk: string;
};

export type ClientPool = {
  id: string;
  days: number;
  startBlock: number;
  endBlock: number;
  blockCount: number;
  currentBlock: number;
  blocksElapsed: number;
  blocksLeft: number;
  strikeSats: string;
  collateralSats: string;
  satsPerPhDay: number;
  accruedHashprice: string;
  estimatedHashprice: string;
  live: boolean;
  status: "awaiting_float" | "open" | "awaiting_attestation" | "settled";
  poolAddress: string | null;
  oraclePubkey: string | null;
  pulseKey: string | null;
  ctrlId: string | null;
  longCallId: string | null;
  shortCallId: string | null;
  longPutId: string | null;
  shortPutId: string | null;
  genesisTxid: string | null;
  operatorExitDelay: number;
  potSats: string;
  issuedUnits: string;
  deskLongUnits: string;
  deskShortUnits: string;
  settledHashprice: string | null;
  quote: ClientPoolQuote | null;
};

export type ClientPoolCatalog = {
  network: string;
  deskPubkey: string;
  oraclePubkey: string | null;
  draining: boolean;
  spreadBps: number;
  spotCents: number | null;
  hashprice: NetworkHashprice | null;
  pools: ClientPool[];
};

export type ClientPoolOrder = {
  orderId: string;
  poolId: string;
  days: number;
  startBlock: number;
  endBlock: number;
  side: HashpriceBundleSide;
  action: PoolTradeAction;
  quantity: string;
  unitPriceSats: string;
  totalSats: string;
  assetIds: [string, string];
  userAddress: string;
  payAddress: string;
  payScriptHex: string;
  deadline: number;
  createdAt: number;
  status: "waiting" | "minting" | "filled" | "expired" | "refunded";
  depositTxid?: string;
  fillTxid?: string;
  refundTxid?: string;
  note?: string;
};

export type WalletTokenHolding = {
  poolId: string;
  days: number;
  startBlock: number;
  endBlock: number;
  strikeSats: bigint;
  collateralSats: bigint;
  status: ClientPool["status"];
  settledHashprice: bigint | null;
  longCallUnits: bigint;
  shortCallUnits: bigint;
  longPutUnits: bigint;
  shortPutUnits: bigint;
  /** Paired `shortCall + longPut` bundles (Protect revenue). */
  shortBundles: bigint;
  /** Paired `longCall + shortPut` bundles (Buy exposure). */
  longBundles: bigint;
  claimableSats: bigint | null;
};

const FALLBACK_SATS_PER_PH_DAY = 44_000;
const FALLBACK_BLOCK_HEIGHT = 978_500;

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** Local indicative fallback catalog when `/api/pools` is unreachable (e.g. standalone static build). */
export function indicativePoolCatalog(
  hashprice: NetworkHashprice | null,
  spotCents: number | null,
): ClientPoolCatalog {
  const satsPerPhDay = hashprice?.satsPerPhDay && hashprice.satsPerPhDay > 0
    ? hashprice.satsPerPhDay
    : FALLBACK_SATS_PER_PH_DAY;
  const currentBlock = hashprice?.blockHeight && hashprice.blockHeight > 0
    ? hashprice.blockHeight
    : FALLBACK_BLOCK_HEIGHT;

  const pools: ClientPool[] = HASHPRICE_TENORS.map((days) => {
    const spec = hashpricePositionSpec({ days, currentBlock, satsPerPhDay });
    const mark = computeHashpriceMark({
      collateral: spec.collateralSats,
      strike: spec.strikeSats,
      startBlock: BigInt(spec.startBlock),
      endBlock: BigInt(spec.endBlock),
      currentBlock: BigInt(currentBlock),
      satsPerPhDay: BigInt(Math.round(satsPerPhDay)),
    });
    const q = quoteHashpriceBundles({
      collateral: spec.collateralSats,
      estimatedHashprice: mark.estimatedHashprice,
      spreadBps: HASHPRICE_FORWARD_SPREAD_BPS,
    });
    return {
      id: spec.id,
      days: spec.days,
      startBlock: spec.startBlock,
      endBlock: spec.endBlock,
      blockCount: spec.blockCount,
      currentBlock,
      blocksElapsed: Number(mark.blocksElapsed),
      blocksLeft: Number(mark.blocksLeft),
      strikeSats: spec.strikeSats.toString(),
      collateralSats: spec.collateralSats.toString(),
      satsPerPhDay: Math.round(satsPerPhDay),
      accruedHashprice: mark.accruedHashprice.toString(),
      estimatedHashprice: mark.estimatedHashprice.toString(),
      live: false,
      status: "awaiting_float",
      poolAddress: null,
      oraclePubkey: CONFIG.oraclePubkey,
      pulseKey: null,
      ctrlId: null,
      longCallId: null,
      shortCallId: null,
      longPutId: null,
      shortPutId: null,
      genesisTxid: null,
      operatorExitDelay: Number(ACTIVE_PROFILE.exit),
      potSats: "0",
      issuedUnits: "0",
      deskLongUnits: "0",
      deskShortUnits: "0",
      settledHashprice: null,
      quote: q
        ? {
            fairLong: q.fairLong.toString(),
            fairShort: q.fairShort.toString(),
            longBid: q.longBid.toString(),
            longAsk: q.longAsk.toString(),
            shortBid: q.shortBid.toString(),
            shortAsk: q.shortAsk.toString(),
          }
        : null,
    };
  });

  return {
    network: CONFIG.network,
    deskPubkey: CONFIG.desks[0]?.pubkey ?? "",
    oraclePubkey: CONFIG.oraclePubkey,
    draining: false,
    spreadBps: HASHPRICE_FORWARD_SPREAD_BPS,
    spotCents,
    hashprice,
    pools,
  };
}

export async function fetchPoolCatalog(): Promise<ClientPoolCatalog | null> {
  try {
    const res = await fetch("./api/pools", { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const body = (await res.json()) as ClientPoolCatalog;
    if (!body || !Array.isArray(body.pools)) return null;
    return body;
  } catch {
    return null;
  }
}

export async function fetchOracleHashprice(): Promise<NetworkHashprice | null> {
  try {
    const res = await fetch("./oracle/hashprice", { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const body = (await res.json()) as NetworkHashprice;
    return body && typeof body.satsPerPhDay === "number" && body.satsPerPhDay > 0 ? body : null;
  } catch {
    return null;
  }
}

export async function requestPoolOrder(input: {
  poolId: string;
  side: HashpriceBundleSide;
  action: PoolTradeAction;
  quantity: number;
  userAddress: string;
}): Promise<{ ok: true; order: ClientPoolOrder } | { ok: false; error: string }> {
  try {
    const res = await fetch("./api/pools/quote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => ({}))) as { order?: ClientPoolOrder; error?: string };
    if (!res.ok || !body.order) {
      return { ok: false, error: body.error || "Unable to get a firm hashprice quote right now." };
    }
    return { ok: true, order: body.order };
  } catch {
    return { ok: false, error: "Could not reach the desk for a firm hashprice quote." };
  }
}

export async function fetchPoolOrders(userAddress: string): Promise<ClientPoolOrder[]> {
  if (!userAddress) return [];
  try {
    const res = await fetch(`./api/pools/orders?address=${encodeURIComponent(userAddress)}`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { orders?: ClientPoolOrder[] };
    return Array.isArray(body.orders) ? body.orders : [];
  } catch {
    return [];
  }
}

/** Rebuild `HashpricePosition` locally in the browser to verify the pool address and pinned oracle key. */
export function verifyPoolContract(
  pool: ClientPool,
  keys: { serverKey: Uint8Array; emulatorKey: Uint8Array },
): { ok: boolean; reason?: string } {
  if (
    !pool.live ||
    !pool.poolAddress ||
    !pool.ctrlId ||
    !pool.longCallId ||
    !pool.shortCallId ||
    !pool.longPutId ||
    !pool.shortPutId ||
    !pool.pulseKey ||
    !pool.oraclePubkey
  ) {
    return { ok: false, reason: "Pool is not deployed on Arkade yet." };
  }
  if (CONFIG.oraclePubkey && pool.oraclePubkey.toLowerCase() !== CONFIG.oraclePubkey.toLowerCase()) {
    return { ok: false, reason: "Pool oracle key does not match this page’s pinned oracle." };
  }
  try {
    const rebuilt = bindHashpricePosition({
      startBlock: BigInt(pool.startBlock),
      endBlock: BigInt(pool.endBlock),
      collateral: BigInt(pool.collateralSats),
      strike: BigInt(pool.strikeSats),
      oraclePk: hexToBytes(pool.oraclePubkey),
      pulseKey: hexToBytes(pool.pulseKey),
      ctrlId: pool.ctrlId,
      longCallId: pool.longCallId,
      shortCallId: pool.shortCallId,
      longPutId: pool.longPutId,
      shortPutId: pool.shortPutId,
      operatorExitDelay: BigInt(pool.operatorExitDelay),
      serverKey: keys.serverKey,
      emulatorKey: keys.emulatorKey,
      hrp: ACTIVE_PROFILE.hrp,
    });
    if (rebuilt.poolAddress !== pool.poolAddress) {
      return { ok: false, reason: "Rebuilt HashpricePosition address does not match the desk’s pool address." };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "Could not verify pool contract." };
  }
}

const indexer = new RestIndexerProvider(ACTIVE_ARK_URL);

/** Read live Arkade VTXOs for `userAddress` to find any held 4-leg `HashpricePosition` tokens. */
export async function fetchWalletPoolHoldings(
  userAddress: string,
  pools: readonly ClientPool[],
): Promise<WalletTokenHolding[]> {
  if (!userAddress) return [];
  const livePools = pools.filter((p) => p.live && p.longCallId && p.shortCallId && p.longPutId && p.shortPutId);
  if (!livePools.length) return [];
  try {
    const scriptHex = bytesToHex(ArkAddress.decode(userAddress).pkScript);
    const page = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true });
    const vtxos = page.vtxos ?? [];
    const out: WalletTokenHolding[] = [];
    for (const pool of livePools) {
      const longCallUnits = heldAssetAmount(vtxos, pool.longCallId!);
      const shortCallUnits = heldAssetAmount(vtxos, pool.shortCallId!);
      const longPutUnits = heldAssetAmount(vtxos, pool.longPutId!);
      const shortPutUnits = heldAssetAmount(vtxos, pool.shortPutId!);
      if (longCallUnits === 0n && shortCallUnits === 0n && longPutUnits === 0n && shortPutUnits === 0n) continue;
      const collateralSats = BigInt(pool.collateralSats);
      const strikeSats = BigInt(pool.strikeSats);
      const settledHashprice = pool.settledHashprice !== null ? BigInt(pool.settledHashprice) : null;
      let claimableSats: bigint | null = null;
      if (settledHashprice !== null) {
        const per = hashpriceLegPayoffs({
          collateral: collateralSats,
          strike: strikeSats,
          hashprice: settledHashprice,
        });
        claimableSats =
          longCallUnits * per.longCall +
          shortCallUnits * per.shortCall +
          longPutUnits * per.longPut +
          shortPutUnits * per.shortPut;
      }
      out.push({
        poolId: pool.id,
        days: pool.days,
        startBlock: pool.startBlock,
        endBlock: pool.endBlock,
        strikeSats,
        collateralSats,
        status: pool.status,
        settledHashprice,
        longCallUnits,
        shortCallUnits,
        longPutUnits,
        shortPutUnits,
        shortBundles: minBig(shortCallUnits, longPutUnits),
        longBundles: minBig(longCallUnits, shortPutUnits),
        claimableSats,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Exact integer bundle payout in sats for `quantity` PH/s at a realized block-range `hashpriceSats`. */
export function bundlePayoutAt(
  pool: Pick<ClientPool, "collateralSats" | "strikeSats">,
  side: HashpriceBundleSide,
  quantity: number,
  hashpriceSats: bigint,
): bigint {
  const { longPair, shortPair } = hashpriceLegPayoffs({
    collateral: BigInt(pool.collateralSats),
    strike: BigInt(pool.strikeSats),
    hashprice: hashpriceSats < 0n ? 0n : hashpriceSats,
  });
  return BigInt(quantity) * (side === "long" ? longPair : shortPair);
}
