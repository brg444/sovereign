import { ArkAddress, RestIndexerProvider } from "@arkade-os/sdk";

import { bindTokenizedPool } from "../../protocol/contracts.ts";
import type { SurfacePoint } from "../../protocol/deribit.ts";
import {
  hashpriceSeriesSpec,
  quotePoolTokens,
  usdPerPhDayAt,
  type HashpriceRole,
  type NetworkHashprice,
  type PoolTokenSide,
  type PoolTradeAction,
} from "../../protocol/hashprice.ts";
import { bytesToHex, hexToBytes } from "../../protocol/hex.ts";
import { heldAssetAmount, poolTokenPayoffs } from "../../protocol/pool.ts";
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
  vol: number;
};

export type ClientPool = {
  id: string;
  role: HashpriceRole;
  kind: 2 | 3;
  days: number;
  expiry: number;
  strikeCents: number;
  limitCents: number;
  strikeUsdPerPhDay: number;
  limitUsdPerPhDay: number;
  unitCollateral: string;
  minedSatsPerPh: string;
  satsPerPhDay: number;
  live: boolean;
  status: "awaiting_float" | "open" | "settled" | "expired";
  poolAddress: string | null;
  oraclePubkey: string | null;
  pulseKey: string | null;
  ctrlId: string | null;
  longId: string | null;
  shortId: string | null;
  genesisTxid: string | null;
  operatorExitDelay: number;
  potSats: string;
  issuedUnits: string;
  deskLongUnits: string;
  deskShortUnits: string;
  settledPriceCents: string | null;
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
  role: HashpriceRole;
  kind: 2 | 3;
  token: PoolTokenSide;
  action: PoolTradeAction;
  quantity: string;
  unitPriceSats: string;
  totalSats: string;
  assetId: string;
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
  role: HashpriceRole;
  days: number;
  expiry: number;
  strikeCents: number;
  limitCents: number;
  unitCollateral: bigint;
  status: ClientPool["status"];
  settledPriceCents: bigint | null;
  longAssetId: string;
  shortAssetId: string;
  longUnits: bigint;
  shortUnits: bigint;
  claimableSats: bigint | null;
};

const FALLBACK_SATS_PER_PH_DAY = 52_000;

/** Local indicative fallback catalog when the backend `/api/pools` proxy is not running (e.g. standalone static build). */
export function indicativePoolCatalog(
  spotCents: number,
  points: SurfacePoint[] | null,
  hashprice: NetworkHashprice | null,
  now: number,
): ClientPoolCatalog {
  const satsPerPhDay = hashprice?.satsPerPhDay ?? FALLBACK_SATS_PER_PH_DAY;
  const pools: ClientPool[] = [];
  for (const role of ["protect", "exposure"] as const) {
    for (const days of HASHPRICE_TENORS) {
      const spec = hashpriceSeriesSpec({ role, days, spotCents, satsPerPhDay, now });
      const q = quotePoolTokens({
        kind: spec.kind,
        unitCollateral: spec.unitCollateral,
        spotCents,
        strikeCents: spec.strikeCents,
        limitCents: spec.limitCents,
        expiry: spec.expiry,
        now,
        points,
      });
      pools.push({
        id: spec.id,
        role: spec.role,
        kind: spec.kind,
        days: spec.days,
        expiry: spec.expiry,
        strikeCents: spec.strikeCents,
        limitCents: spec.limitCents,
        strikeUsdPerPhDay: Number(usdPerPhDayAt(spec.satsPerPhDay, spec.strikeCents).toFixed(2)),
        limitUsdPerPhDay: Number(usdPerPhDayAt(spec.satsPerPhDay, spec.limitCents).toFixed(2)),
        unitCollateral: spec.unitCollateral.toString(),
        minedSatsPerPh: spec.minedSatsPerPh.toString(),
        satsPerPhDay: spec.satsPerPhDay,
        live: false,
        status: "awaiting_float",
        poolAddress: null,
        oraclePubkey: CONFIG.oraclePubkey,
        pulseKey: null,
        ctrlId: null,
        longId: null,
        shortId: null,
        genesisTxid: null,
        operatorExitDelay: Number(ACTIVE_PROFILE.exit),
        potSats: "0",
        issuedUnits: "0",
        deskLongUnits: "0",
        deskShortUnits: "0",
        settledPriceCents: null,
        quote: q
          ? {
              fairLong: q.fairLong.toString(),
              fairShort: q.fairShort.toString(),
              longBid: q.longBid.toString(),
              longAsk: q.longAsk.toString(),
              shortBid: q.shortBid.toString(),
              shortAsk: q.shortAsk.toString(),
              vol: Number(q.vol.toFixed(4)),
            }
          : null,
      });
    }
  }
  return {
    network: CONFIG.network,
    deskPubkey: CONFIG.desks[0]?.pubkey ?? "",
    oraclePubkey: CONFIG.oraclePubkey,
    draining: false,
    spreadBps: 1000,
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
  token: PoolTokenSide;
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
      return { ok: false, error: body.error || "Unable to get a firm token quote right now." };
    }
    return { ok: true, order: body.order };
  } catch {
    return { ok: false, error: "Could not reach the desk for a firm token quote." };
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

/** Rebuild `TokenizedPool` locally in the browser to verify the pool address and pinned oracle key. */
export function verifyPoolContract(
  pool: ClientPool,
  keys: { serverKey: Uint8Array; emulatorKey: Uint8Array },
): { ok: boolean; reason?: string } {
  if (!pool.live || !pool.poolAddress || !pool.ctrlId || !pool.longId || !pool.shortId || !pool.pulseKey || !pool.oraclePubkey) {
    return { ok: false, reason: "Pool is not deployed on Arkade yet." };
  }
  if (CONFIG.oraclePubkey && pool.oraclePubkey.toLowerCase() !== CONFIG.oraclePubkey.toLowerCase()) {
    return { ok: false, reason: "Pool oracle key does not match this page’s pinned oracle." };
  }
  try {
    const rebuilt = bindTokenizedPool({
      kind: pool.kind,
      strike: BigInt(pool.strikeCents),
      limit: BigInt(pool.limitCents),
      collateral: BigInt(pool.unitCollateral),
      expiry: BigInt(pool.expiry),
      oraclePk: hexToBytes(pool.oraclePubkey),
      pulseKey: hexToBytes(pool.pulseKey),
      ctrlId: pool.ctrlId,
      longId: pool.longId,
      shortId: pool.shortId,
      operatorExitDelay: BigInt(pool.operatorExitDelay),
      serverKey: keys.serverKey,
      emulatorKey: keys.emulatorKey,
      hrp: ACTIVE_PROFILE.hrp,
    });
    if (rebuilt.poolAddress !== pool.poolAddress) {
      return { ok: false, reason: "Rebuilt TokenizedPool address does not match the desk’s pool address." };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "Could not verify pool contract." };
  }
}

const indexer = new RestIndexerProvider(ACTIVE_ARK_URL);

/** Read live Arkade VTXOs for `userAddress` to find any held `TokenizedPool` LONG/SHORT tokens. */
export async function fetchWalletPoolHoldings(
  userAddress: string,
  pools: readonly ClientPool[],
): Promise<WalletTokenHolding[]> {
  if (!userAddress) return [];
  const livePools = pools.filter((p) => p.live && p.longId && p.shortId);
  if (!livePools.length) return [];
  try {
    const scriptHex = bytesToHex(ArkAddress.decode(userAddress).pkScript);
    const page = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true });
    const vtxos = page.vtxos ?? [];
    const out: WalletTokenHolding[] = [];
    for (const pool of livePools) {
      const longUnits = heldAssetAmount(vtxos, pool.longId!);
      const shortUnits = heldAssetAmount(vtxos, pool.shortId!);
      if (longUnits === 0n && shortUnits === 0n) continue;
      const unitCollateral = BigInt(pool.unitCollateral);
      const settledPriceCents = pool.settledPriceCents ? BigInt(pool.settledPriceCents) : null;
      let claimableSats: bigint | null = null;
      if (settledPriceCents !== null) {
        const { longPay, shortPay } = poolTokenPayoffs({
          kind: pool.kind,
          priceCents: settledPriceCents,
          strikeCents: BigInt(pool.strikeCents),
          limitCents: BigInt(pool.limitCents),
          unitCollateral,
        });
        claimableSats = longUnits * longPay + shortUnits * shortPay;
      }
      out.push({
        poolId: pool.id,
        role: pool.role,
        days: pool.days,
        expiry: pool.expiry,
        strikeCents: pool.strikeCents,
        limitCents: pool.limitCents,
        unitCollateral,
        status: pool.status,
        settledPriceCents,
        longAssetId: pool.longId!,
        shortAssetId: pool.shortId!,
        longUnits,
        shortUnits,
        claimableSats,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Per-token-side payout in sats for `quantity` PH/s tokens at `priceCents`. */
export function tokenPayoutAt(
  pool: Pick<ClientPool, "kind" | "strikeCents" | "limitCents" | "unitCollateral">,
  token: PoolTokenSide,
  quantity: number,
  priceCents: number,
): bigint {
  const { longPay, shortPay } = poolTokenPayoffs({
    kind: pool.kind,
    priceCents: BigInt(Math.max(1, Math.round(priceCents))),
    strikeCents: BigInt(pool.strikeCents),
    limitCents: BigInt(pool.limitCents),
    unitCollateral: BigInt(pool.unitCollateral),
  });
  return BigInt(quantity) * (token === "long" ? longPay : shortPay);
}
