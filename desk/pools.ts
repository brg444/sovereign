import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  ArkAddress,
  arkade,
  asset,
  buildOffchainTx,
  DefaultVtxo,
  Extension,
  P2A,
  SingleKey,
  Transaction,
  type ArkProvider,
  type CSVMultisigTapscript,
  type EmulatorProvider,
  type ExtendedVirtualCoin,
  type IndexerProvider,
  type Wallet,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";

import tokenizedPoolArtifact from "../contracts/tokenized_pool.artifact.json" with { type: "json" };
import {
  DESK_SPREAD_BPS,
  DUST_SATS,
  QUOTE_TTL_S,
  TOKENIZED_POOL_PROGRAM_ID,
  type OptionKind,
} from "../protocol/constants.ts";
import { bindTokenizedPool, payoutVtxo } from "../protocol/contracts.ts";
import { poolSettledPriceCents } from "../protocol/cospend.ts";
import type { SurfacePoint } from "../protocol/deribit.ts";
import { reboardPoolDelegation, reboardPoolTemplate, type Executor } from "../protocol/executor.ts";
import {
  hashpriceSeriesSpec,
  quotePoolTokens,
  usdPerPhDayAt,
  type HashpriceRole,
  type NetworkHashprice,
  type PoolTokenSide,
  type PoolTradeAction,
} from "../protocol/hashprice.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import {
  buildPoolBurn,
  buildPoolIssue,
  heldAssetAmount,
  POOL_UNITS_MAX,
  type PoolAnnouncement,
} from "../protocol/pool.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";
import { settleEmulatorTx } from "./finalize.ts";

/**
 * Sovereign desk TokenizedPool manager (`contracts/tokenized_pool.ark`):
 * - Maintains 1-PH/s benchmark Hashprice pools across `protect` (kind 2 Put Spread)
 *   and `exposure` (kind 3 Call Spread) for configured tenors (default 30d, 90d).
 * - Bootstraps pools on Arkade automatically once the desk has float, delegates
 *   reboarding to `executord`, and announces deployed pools over Nostr NIP-78.
 * - Quotes live Long/Short bid & ask prices from Deribit IV, accepts firm 60s buy/sell
 *   orders with unique deterministic deposit addresses, auto-issues inventory via
 *   `TokenizedPool.issue(q)`, delivers real Arkade tokens/BTC, and refunds late deposits.
 */

export type DeployedPool = {
  id: string;
  role: HashpriceRole;
  kind: 2 | 3;
  days: number;
  strikeCents: number;
  limitCents: number;
  unitCollateral: string;
  minedSatsPerPh: string;
  satsPerPhDay: number;
  expiry: number;
  operatorExitDelay: number;
  oraclePubkey: string;
  pulseKey: string;
  ctrlId: string;
  longId: string;
  shortId: string;
  poolAddress: string;
  genesisTxid: string;
  createdAt: number;
  announced?: boolean;
  delegated?: boolean;
};

export type PoolOrderStatus = "waiting" | "minting" | "filled" | "expired" | "refunded";

export type PoolOrder = {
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
  status: PoolOrderStatus;
  depositTxid?: string;
  fillTxid?: string;
  refundTxid?: string;
  note?: string;
};

export type PoolSnapshot = {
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
  quote: {
    fairLong: string;
    fairShort: string;
    longBid: string;
    longAsk: string;
    shortBid: string;
    shortAsk: string;
    vol: number;
  } | null;
};

export type PoolCatalogResponse = {
  network: string;
  deskPubkey: string;
  oraclePubkey: string | null;
  draining: boolean;
  spreadBps: number;
  spotCents: number | null;
  hashprice: NetworkHashprice | null;
  pools: PoolSnapshot[];
};

const BOOTSTRAP_MIN_SATS = 10_000n;
const LATE_REFUND_WINDOW_S = 24 * 3600;
const FILL_GRACE_S = 30;
const ORDER_RETENTION_S = 7 * 24 * 3600;
const MAX_OPEN_ORDERS = 200;

/** Deterministic per-order private key derived from the desk key so deposits never collide and survive restarts. */
export function orderSecret(deskSecret: Uint8Array, orderId: string): Uint8Array {
  return createHash("sha256")
    .update(deskSecret)
    .update("sovereign-pool-order-v1")
    .update(orderId)
    .digest();
}

export function deriveOrderDeposit(input: {
  deskSecret: Uint8Array;
  orderId: string;
  serverKey: Uint8Array;
  exit: bigint;
  hrp: string;
}): { identity: SingleKey; script: DefaultVtxo.Script; address: string; scriptHex: string } {
  const secret = orderSecret(input.deskSecret, input.orderId);
  const identity = SingleKey.fromHex(bytesToHex(secret));
  const pubkey = schnorr.getPublicKey(secret);
  const script = payoutVtxo(pubkey, input.serverKey, input.exit);
  return {
    identity,
    script,
    address: script.address(input.hrp, xOnly(input.serverKey)).encode(),
    scriptHex: bytesToHex(script.pkScript),
  };
}

export function announcementOf(pool: DeployedPool, deskPubkey: string): PoolAnnouncement {
  return {
    v: 1,
    type: "tokenized_pool",
    program_id: TOKENIZED_POOL_PROGRAM_ID,
    pool_id: pool.id,
    role: pool.role,
    kind: pool.kind,
    days: pool.days,
    strike: String(pool.strikeCents),
    limit: String(pool.limitCents),
    collateral: pool.unitCollateral,
    expiry: pool.expiry,
    operator_exit_delay: pool.operatorExitDelay,
    oracle_pubkey: pool.oraclePubkey,
    pulse_key: pool.pulseKey,
    ctrl_id: pool.ctrlId,
    long_id: pool.longId,
    short_id: pool.shortId,
    pool_address: pool.poolAddress,
    genesis_txid: pool.genesisTxid,
    sats_per_ph_day: pool.satsPerPhDay,
    desk_pubkey: deskPubkey,
  };
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, filePath);
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
}

export type PoolLiveChainState = {
  poolCoin: { txid: string; vout: number; value: bigint; prevTx?: Uint8Array } | null;
  potSats: bigint;
  settledPriceCents: bigint | null;
};

export type PoolChainAdapter = {
  readPoolState(pool: DeployedPool): Promise<PoolLiveChainState>;
  readDeskInventory(assetIds: readonly string[]): Promise<{ freeSats: bigint; balances: Record<string, bigint> }>;
  bootstrapPool(input: {
    id: string;
    role: HashpriceRole;
    kind: 2 | 3;
    days: number;
    strikeCents: number;
    limitCents: number;
    unitCollateral: bigint;
    minedSatsPerPh: bigint;
    satsPerPhDay: number;
    expiry: number;
    oraclePubkey: string;
  }): Promise<DeployedPool>;
  issueUnits(pool: DeployedPool, quantity: bigint): Promise<string>;
  burnUnits(pool: DeployedPool, quantity: bigint): Promise<string>;
  deliverTokens(recipientAddress: string, assetId: string, quantity: bigint): Promise<string>;
  deliverSats(recipientAddress: string, sats: bigint): Promise<string>;
  readDepositVtxos(scriptHex: string): Promise<Array<{ txid: string; vout: number; value: bigint; assets: Array<{ assetId: string; amount: bigint }> }>>;
  sweepDeposit(input: {
    orderId: string;
    toAddress: string;
    vtxos: Array<{ txid: string; vout: number; value: bigint; assets: Array<{ assetId: string; amount: bigint }> }>;
  }): Promise<string>;
  announcePool(ann: PoolAnnouncement): Promise<void>;
  delegateReboard(pool: DeployedPool): Promise<void>;
};

export type PoolManagerConfig = {
  dataDir: string;
  network: string;
  hrp: string;
  exit: bigint;
  deskPubkey: string;
  deskSecret: Uint8Array;
  serverKey: Uint8Array;
  tenors?: number[];
  maxUnitsPerOrder?: bigint;
  spreadBps?: number;
  volOverride?: number | null;
  getOraclePubkey: () => string | null;
  getSpotCents: () => number | null;
  getSurface: () => Promise<SurfacePoint[] | null>;
  getHashprice: () => Promise<NetworkHashprice | null>;
  isDraining: () => boolean;
  chain: PoolChainAdapter;
  now?: () => number;
};

export class PoolManager {
  private readonly poolsFile: string;
  private readonly ordersFile: string;
  private readonly cfg: PoolManagerConfig;
  private readonly tenors: number[];
  private readonly maxUnits: bigint;
  private pools: DeployedPool[] = [];
  private orders: PoolOrder[] = [];
  private stateCache = new Map<string, { at: number; state: PoolLiveChainState }>();
  private inventoryCache: { at: number; freeSats: bigint; balances: Record<string, bigint> } | null = null;
  private bootstrapping = false;
  private processingOrders = false;

  constructor(cfg: PoolManagerConfig) {
    this.cfg = cfg;
    this.poolsFile = path.join(cfg.dataDir, "pools.json");
    this.ordersFile = path.join(cfg.dataDir, "pool-orders.json");
    this.tenors = cfg.tenors?.length ? cfg.tenors : [30, 90];
    this.maxUnits = cfg.maxUnitsPerOrder ?? 1000n;
  }

  private now(): number {
    return this.cfg.now?.() ?? Math.floor(Date.now() / 1000);
  }

  async open(): Promise<void> {
    this.pools = await readJsonFile<DeployedPool[]>(this.poolsFile, []);
    this.orders = await readJsonFile<PoolOrder[]>(this.ordersFile, []);
  }

  private async savePools(): Promise<void> {
    await atomicWriteJson(this.poolsFile, this.pools);
  }

  private async saveOrders(): Promise<void> {
    await atomicWriteJson(this.ordersFile, this.orders);
  }

  listDeployed(): DeployedPool[] {
    return [...this.pools];
  }

  /**
   * Ensure all benchmark series (protect & exposure × configured tenors) exist on Arkade
   * once oracle pubkey, spot, hashprice, and desk float are available.
   */
  async maintain(): Promise<void> {
    await this.processOrders();
    if (this.bootstrapping || this.cfg.isDraining()) return;
    const oraclePubkey = this.cfg.getOraclePubkey();
    const spotCents = this.cfg.getSpotCents();
    if (!oraclePubkey || !spotCents || spotCents <= 0) return;

    const hashprice = await this.cfg.getHashprice().catch(() => null);
    if (!hashprice || !(hashprice.satsPerPhDay > 0)) return;

    const now = this.now();
    const active = this.pools.filter((p) => p.oraclePubkey === oraclePubkey && p.expiry > now + 2 * 86_400);

    // Announce & delegate any already-deployed pool that missed announcement.
    let dirty = false;
    for (const pool of active) {
      if (!pool.announced) {
        try {
          await this.cfg.chain.announcePool(announcementOf(pool, this.cfg.deskPubkey));
          pool.announced = true;
          dirty = true;
        } catch {
          // Retry next cycle.
        }
      }
      if (!pool.delegated) {
        try {
          await this.cfg.chain.delegateReboard(pool);
          pool.delegated = true;
          dirty = true;
        } catch {
          // Retry next cycle.
        }
      }
    }
    if (dirty) await this.savePools();

    // Determine which benchmark (role, days) slots need a live pool.
    const missing: Array<{ role: HashpriceRole; days: number }> = [];
    for (const role of ["protect", "exposure"] as const) {
      for (const days of this.tenors) {
        const has = active.some((p) => p.role === role && p.days === days);
        if (!has) missing.push({ role, days });
      }
    }
    if (!missing.length) return;

    const inv = await this.readInventory(true).catch(() => null);
    if (!inv || inv.freeSats < BOOTSTRAP_MIN_SATS) return;

    this.bootstrapping = true;
    try {
      for (const slot of missing) {
        const check = await this.readInventory(true).catch(() => null);
        if (!check || check.freeSats < BOOTSTRAP_MIN_SATS) break;
        const spec = hashpriceSeriesSpec({
          role: slot.role,
          days: slot.days,
          spotCents,
          satsPerPhDay: hashprice.satsPerPhDay,
          now: this.now(),
        });
        const deployed = await this.cfg.chain.bootstrapPool({
          id: spec.id,
          role: spec.role,
          kind: spec.kind,
          days: spec.days,
          strikeCents: spec.strikeCents,
          limitCents: spec.limitCents,
          unitCollateral: spec.unitCollateral,
          minedSatsPerPh: spec.minedSatsPerPh,
          satsPerPhDay: spec.satsPerPhDay,
          expiry: spec.expiry,
          oraclePubkey,
        });
        this.pools.push(deployed);
        await this.savePools();
        try {
          await this.cfg.chain.announcePool(announcementOf(deployed, this.cfg.deskPubkey));
          deployed.announced = true;
        } catch {
          // Will retry in maintain().
        }
        try {
          await this.cfg.chain.delegateReboard(deployed);
          deployed.delegated = true;
        } catch {
          // Will retry in maintain().
        }
        await this.savePools();
      }
    } catch (err) {
      console.error("pool bootstrap", err instanceof Error ? err.message : err);
    } finally {
      this.bootstrapping = false;
    }
  }

  private async readInventory(force = false): Promise<{ freeSats: bigint; balances: Record<string, bigint> }> {
    const nowMs = Date.now();
    if (!force && this.inventoryCache && nowMs - this.inventoryCache.at < 8_000) {
      return { freeSats: this.inventoryCache.freeSats, balances: this.inventoryCache.balances };
    }
    const ids = this.pools.flatMap((p) => [p.longId, p.shortId]);
    const fresh = await this.cfg.chain.readDeskInventory(ids);
    this.inventoryCache = { at: nowMs, ...fresh };
    return fresh;
  }

  private async readPoolState(pool: DeployedPool, force = false): Promise<PoolLiveChainState> {
    const nowMs = Date.now();
    const cached = this.stateCache.get(pool.id);
    if (!force && cached && nowMs - cached.at < 10_000) return cached.state;
    const state = await this.cfg.chain.readPoolState(pool);
    this.stateCache.set(pool.id, { at: nowMs, state });
    return state;
  }

  async catalog(): Promise<PoolCatalogResponse> {
    const now = this.now();
    const oraclePubkey = this.cfg.getOraclePubkey();
    const spotCents = this.cfg.getSpotCents();
    const [hashprice, points, inv] = await Promise.all([
      this.cfg.getHashprice().catch(() => null),
      this.cfg.getSurface().catch(() => null),
      this.readInventory().catch(() => ({ freeSats: 0n, balances: {} as Record<string, bigint> })),
    ]);

    const satsPerPhDay = hashprice?.satsPerPhDay ?? 50_000;
    const activeBySlot = new Map<string, DeployedPool>();
    for (const pool of this.pools) {
      if (oraclePubkey && pool.oraclePubkey !== oraclePubkey) continue;
      if (pool.expiry > now - 7 * 86_400) {
        const key = `${pool.role}:${pool.days}`;
        const prev = activeBySlot.get(key);
        if (!prev || pool.expiry > prev.expiry) activeBySlot.set(key, pool);
      }
    }

    const snapshots: PoolSnapshot[] = [];
    for (const role of ["protect", "exposure"] as const) {
      for (const days of this.tenors) {
        const deployed = activeBySlot.get(`${role}:${days}`);
        if (deployed) {
          const chainState = await this.readPoolState(deployed).catch(() => ({
            poolCoin: null,
            potSats: 0n,
            settledPriceCents: null,
          }));
          const unitCol = BigInt(deployed.unitCollateral);
          const issuedUnits = unitCol > 0n ? chainState.potSats / unitCol : 0n;
          const status: PoolSnapshot["status"] = chainState.settledPriceCents !== null
            ? "settled"
            : deployed.expiry <= now
              ? "expired"
              : "open";
          const q = status === "open" && spotCents
            ? quotePoolTokens({
                kind: deployed.kind,
                unitCollateral: unitCol,
                spotCents,
                strikeCents: deployed.strikeCents,
                limitCents: deployed.limitCents,
                expiry: deployed.expiry,
                now,
                points,
                vol: this.cfg.volOverride,
                spreadBps: this.cfg.spreadBps,
              })
            : null;
          snapshots.push({
            id: deployed.id,
            role: deployed.role,
            kind: deployed.kind,
            days: deployed.days,
            expiry: deployed.expiry,
            strikeCents: deployed.strikeCents,
            limitCents: deployed.limitCents,
            strikeUsdPerPhDay: Number(usdPerPhDayAt(deployed.satsPerPhDay, deployed.strikeCents).toFixed(2)),
            limitUsdPerPhDay: Number(usdPerPhDayAt(deployed.satsPerPhDay, deployed.limitCents).toFixed(2)),
            unitCollateral: deployed.unitCollateral,
            minedSatsPerPh: deployed.minedSatsPerPh,
            satsPerPhDay: deployed.satsPerPhDay,
            live: true,
            status,
            poolAddress: deployed.poolAddress,
            oraclePubkey: deployed.oraclePubkey,
            pulseKey: deployed.pulseKey,
            ctrlId: deployed.ctrlId,
            longId: deployed.longId,
            shortId: deployed.shortId,
            genesisTxid: deployed.genesisTxid,
            operatorExitDelay: deployed.operatorExitDelay,
            potSats: chainState.potSats.toString(),
            issuedUnits: issuedUnits.toString(),
            deskLongUnits: (inv.balances[deployed.longId] ?? 0n).toString(),
            deskShortUnits: (inv.balances[deployed.shortId] ?? 0n).toString(),
            settledPriceCents: chainState.settledPriceCents !== null ? chainState.settledPriceCents.toString() : null,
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
          continue;
        }

        // Not deployed on Arkade yet (e.g. awaiting desk float): serve live indicative series preview.
        if (!spotCents) continue;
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
          vol: this.cfg.volOverride,
          spreadBps: this.cfg.spreadBps,
        });
        snapshots.push({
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
          oraclePubkey,
          pulseKey: null,
          ctrlId: null,
          longId: null,
          shortId: null,
          genesisTxid: null,
          operatorExitDelay: Number(this.cfg.exit),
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
      network: this.cfg.network,
      deskPubkey: this.cfg.deskPubkey,
      oraclePubkey,
      draining: this.cfg.isDraining(),
      spreadBps: this.cfg.spreadBps ?? DESK_SPREAD_BPS,
      spotCents,
      hashprice,
      pools: snapshots,
    };
  }

  /** Create a 60-second firm token Buy or Sell order with a unique deterministic deposit address. */
  async createOrder(input: {
    poolId: string;
    token: PoolTokenSide;
    action: PoolTradeAction;
    quantity: bigint;
    userAddress: string;
  }): Promise<{ ok: true; order: PoolOrder } | { ok: false; status: number; error: string }> {
    if (this.cfg.isDraining()) return { ok: false, status: 503, error: "Desk is currently draining." };
    const now = this.now();
    const openCount = this.orders.filter((o) => o.status === "waiting" && o.deadline > now).length;
    if (openCount >= MAX_OPEN_ORDERS) return { ok: false, status: 429, error: "Too many open pool quotes. Try again shortly." };

    if (input.quantity <= 0n || input.quantity > this.maxUnits || input.quantity > POOL_UNITS_MAX) {
      return { ok: false, status: 400, error: `Quantity must be between 1 and ${this.maxUnits} PH/s.` };
    }
    let decoded: ArkAddress;
    try {
      decoded = ArkAddress.decode(input.userAddress.trim());
    } catch {
      return { ok: false, status: 400, error: "Invalid Arkade address." };
    }
    if (decoded.hrp !== this.cfg.hrp) {
      return { ok: false, status: 400, error: `Address must be for ${this.cfg.network} (${this.cfg.hrp}1...).` };
    }
    const pool = this.pools.find((p) => p.id === input.poolId);
    if (!pool) {
      return { ok: false, status: 409, error: "This pool is awaiting desk funding before live token trading opens." };
    }
    if (pool.expiry <= now + 300) return { ok: false, status: 409, error: "This pool has expired." };
    const state = await this.readPoolState(pool, true).catch(() => null);
    if (!state?.poolCoin) return { ok: false, status: 503, error: "Pool coin unavailable on indexer." };
    if (state.settledPriceCents !== null) return { ok: false, status: 409, error: "This pool is already settled." };

    const spotCents = this.cfg.getSpotCents();
    const points = await this.cfg.getSurface().catch(() => null);
    if (!spotCents) return { ok: false, status: 503, error: "Bitcoin spot price unavailable." };
    const unitCollateral = BigInt(pool.unitCollateral);
    const quote = quotePoolTokens({
      kind: pool.kind,
      unitCollateral,
      spotCents,
      strikeCents: pool.strikeCents,
      limitCents: pool.limitCents,
      expiry: pool.expiry,
      now,
      points,
      vol: this.cfg.volOverride,
      spreadBps: this.cfg.spreadBps,
    });
    if (!quote) return { ok: false, status: 503, error: "Unable to price this pool right now." };

    const unitPrice = input.token === "long"
      ? (input.action === "buy" ? quote.longAsk : quote.longBid)
      : (input.action === "buy" ? quote.shortAsk : quote.shortBid);
    const totalSats = unitPrice * input.quantity;
    if (totalSats <= DUST_SATS) {
      return { ok: false, status: 400, error: "Order total is below the 330-sat minimum." };
    }

    const assetId = input.token === "long" ? pool.longId : pool.shortId;
    const inv = await this.readInventory(true).catch(() => null);
    if (!inv) return { ok: false, status: 503, error: "Desk inventory unavailable." };

    if (input.action === "buy") {
      const haveTokens = inv.balances[assetId] ?? 0n;
      const needMint = input.quantity > haveTokens ? input.quantity - haveTokens : 0n;
      const needFloat = needMint * unitCollateral + (needMint > 0n ? DUST_SATS * 2n : DUST_SATS);
      if (inv.freeSats < needFloat) {
        return { ok: false, status: 503, error: "Desk float is currently insufficient to mint these tokens." };
      }
    } else {
      if (inv.freeSats < totalSats) {
        return { ok: false, status: 503, error: "Desk float is currently insufficient to buy back these tokens." };
      }
    }

    const orderId = randomBytes(16).toString("hex");
    const deposit = deriveOrderDeposit({
      deskSecret: this.cfg.deskSecret,
      orderId,
      serverKey: this.cfg.serverKey,
      exit: this.cfg.exit,
      hrp: this.cfg.hrp,
    });

    const order: PoolOrder = {
      orderId,
      poolId: pool.id,
      role: pool.role,
      kind: pool.kind,
      token: input.token,
      action: input.action,
      quantity: input.quantity.toString(),
      unitPriceSats: unitPrice.toString(),
      totalSats: totalSats.toString(),
      assetId,
      userAddress: decoded.encode(),
      payAddress: deposit.address,
      payScriptHex: deposit.scriptHex,
      deadline: now + QUOTE_TTL_S,
      createdAt: now,
      status: "waiting",
    };
    this.orders.push(order);
    await this.saveOrders();
    return { ok: true, order };
  }

  listOrders(userAddress?: string): PoolOrder[] {
    const clean = userAddress?.trim();
    const list = clean ? this.orders.filter((o) => o.userAddress === clean) : this.orders;
    return [...list].sort((a, b) => b.createdAt - a.createdAt).slice(0, 100);
  }

  /** Poll open & recently expired orders: fill funded ones, refund late deposits, prune old history. */
  async processOrders(): Promise<void> {
    if (this.processingOrders) return;
    this.processingOrders = true;
    try {
      const now = this.now();
      let changed = false;

      for (const order of this.orders) {
        if (order.status === "filled" || order.status === "refunded") continue;

        const vtxos = await this.cfg.chain.readDepositVtxos(order.payScriptHex).catch(() => []);
        const totalDepositSats = vtxos.reduce((s, c) => s + c.value, 0n);
        const totalDepositAsset = heldAssetAmount(vtxos, order.assetId);

        if (order.status === "waiting" && now <= order.deadline + FILL_GRACE_S) {
          const qty = BigInt(order.quantity);
          const totalSats = BigInt(order.totalSats);
          const pool = this.pools.find((p) => p.id === order.poolId);
          if (!pool) continue;

          if (order.action === "buy" && totalDepositSats >= totalSats) {
            order.depositTxid = vtxos[0]?.txid;
            const inv = await this.readInventory(true).catch(() => null);
            const have = inv?.balances[order.assetId] ?? 0n;
            const needMint = qty > have ? qty - have : 0n;
            if (needMint > 0n) {
              order.status = "minting";
              changed = true;
              await this.saveOrders();
              try {
                await this.cfg.chain.issueUnits(pool, needMint);
              } catch (err) {
                order.note = err instanceof Error ? err.message : "mint failed";
                order.status = "expired";
                await this.saveOrders();
                continue;
              }
            }
            try {
              const fillTxid = await this.cfg.chain.deliverTokens(order.userAddress, order.assetId, qty);
              order.status = "filled";
              order.fillTxid = fillTxid;
              order.note = undefined;
              changed = true;
              await this.saveOrders();
              // Sweep user's BTC payment into desk float (best-effort; retried if needed).
              void this.cfg.chain.sweepDeposit({ orderId: order.orderId, toAddress: "", vtxos }).catch(() => undefined);
            } catch (err) {
              order.note = err instanceof Error ? err.message : "delivery failed";
              changed = true;
            }
          } else if (order.action === "sell" && totalDepositAsset >= qty) {
            order.depositTxid = vtxos[0]?.txid;
            try {
              const fillTxid = await this.cfg.chain.deliverSats(order.userAddress, totalSats);
              order.status = "filled";
              order.fillTxid = fillTxid;
              order.note = undefined;
              changed = true;
              await this.saveOrders();
              void this.cfg.chain.sweepDeposit({ orderId: order.orderId, toAddress: "", vtxos }).catch(() => undefined);
            } catch (err) {
              order.note = err instanceof Error ? err.message : "payout failed";
              changed = true;
            }
          }
          continue;
        }

        if (order.status === "waiting" && now > order.deadline + FILL_GRACE_S) {
          order.status = "expired";
          changed = true;
        }

        // Refund any late or unfillable deposit straight back to the user.
        if (order.status === "expired" && now <= order.deadline + LATE_REFUND_WINDOW_S && vtxos.length > 0 && totalDepositSats > DUST_SATS) {
          try {
            const refundTxid = await this.cfg.chain.sweepDeposit({
              orderId: order.orderId,
              toAddress: order.userAddress,
              vtxos,
            });
            order.status = "refunded";
            order.refundTxid = refundTxid;
            order.note = "Deposit arrived after deadline and was returned.";
            changed = true;
          } catch (err) {
            order.note = err instanceof Error ? err.message : "refund pending";
          }
        }
      }

      const before = this.orders.length;
      this.orders = this.orders.filter((o) => now - o.createdAt < ORDER_RETENTION_S || o.status === "waiting");
      if (this.orders.length !== before) changed = true;
      if (changed) await this.saveOrders();
    } finally {
      this.processingOrders = false;
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asDefaultInput(
  coin: { txid: string; vout: number; value: bigint | number },
  script: DefaultVtxo.Script,
) {
  return {
    txid: coin.txid,
    vout: coin.vout,
    value: Number(coin.value),
    tapLeafScript: script.forfeit(),
    tapTree: script.encode(),
  };
}

/**
 * Live Arkade SDK adapter backing `PoolManager` inside `desk/main.ts`.
 */
export function createArkadePoolAdapter(deps: {
  wallet: Wallet;
  client: Awaited<ReturnType<typeof arkade.Arkade.connect>>;
  ark: ArkProvider;
  indexer: IndexerProvider;
  emulator: EmulatorProvider;
  checkpoint: CSVMultisigTapscript.Type;
  identity: SingleKey;
  deskSecret: Uint8Array;
  deskAddress: string;
  deskScript: DefaultVtxo.Script;
  hrp: string;
  exit: bigint;
  announcePool: (ann: PoolAnnouncement) => Promise<void>;
  getExecutor: () => Promise<Executor | undefined>;
}): PoolChainAdapter {
  const { wallet, client, ark, indexer, emulator, checkpoint, identity, deskSecret, deskAddress, deskScript, hrp, exit } = deps;

  function boundOf(pool: DeployedPool) {
    return bindTokenizedPool({
      kind: pool.kind as OptionKind,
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
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      hrp,
    });
  }

  async function waitForAsset(assetId: string, min: bigint): Promise<ExtendedVirtualCoin[]> {
    for (let i = 0; i < 40; i++) {
      const coins = await wallet.getSpendableVtxos();
      if (heldAssetAmount(coins, assetId) >= min) return coins;
      await delay(250);
    }
    throw new Error(`timed out waiting for asset ${assetId}`);
  }

  async function waitForBurned(assetId: string, ctrlId: string): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const coins = await wallet.getSpendableVtxos();
      if (heldAssetAmount(coins, assetId) === 0n && heldAssetAmount(coins, ctrlId) >= 1n) return;
      await delay(250);
    }
    throw new Error(`timed out waiting for burn of ${assetId}`);
  }

  return {
    async readPoolState(pool: DeployedPool): Promise<PoolLiveChainState> {
      const bound = boundOf(pool);
      const scriptHex = bytesToHex(bound.poolPkScript);
      const live = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true });
      const poolCoin = (live.vtxos ?? []).find((c) => heldAssetAmount([c], pool.ctrlId) === 1n);
      if (!poolCoin) return { poolCoin: null, potSats: 0n, settledPriceCents: null };
      const page = await indexer.getVirtualTxs([poolCoin.txid]);
      const raw = virtualTxsById(page.txs ?? []).get(poolCoin.txid.toLowerCase());
      const prev = raw ? Transaction.fromPSBT(base64.decode(raw)) : undefined;
      const settledPriceCents = prev ? poolSettledPriceCents(prev) : null;
      const val = BigInt(poolCoin.value);
      return {
        poolCoin: {
          txid: poolCoin.txid,
          vout: poolCoin.vout,
          value: val,
          prevTx: prev ? prev.toBytes(true, true) : undefined,
        },
        potSats: val > DUST_SATS ? val - DUST_SATS : 0n,
        settledPriceCents,
      };
    },

    async readDeskInventory(assetIds: readonly string[]) {
      const coins = await wallet.getSpendableVtxos();
      let freeSats = 0n;
      for (const c of coins) {
        if ((c.assets ?? []).length === 0) freeSats += BigInt(c.value);
      }
      const balances: Record<string, bigint> = {};
      for (const id of assetIds) {
        balances[id] = heldAssetAmount(coins, id);
      }
      return { freeSats, balances };
    },

    async bootstrapPool(input): Promise<DeployedPool> {
      const ctrl = await wallet.assetManager.issue({ amount: 1n });
      await waitForAsset(ctrl.assetId, 1n);

      const longIssued = await wallet.assetManager.issue({ amount: 1n, controlAssetId: ctrl.assetId });
      await waitForAsset(longIssued.assetId, 1n);
      await wallet.assetManager.burn({ assetId: longIssued.assetId, amount: 1n });
      await waitForBurned(longIssued.assetId, ctrl.assetId);

      const shortIssued = await wallet.assetManager.issue({ amount: 1n, controlAssetId: ctrl.assetId });
      await waitForAsset(shortIssued.assetId, 1n);
      await wallet.assetManager.burn({ assetId: shortIssued.assetId, amount: 1n });
      await waitForBurned(shortIssued.assetId, ctrl.assetId);

      // Fresh PULSE key: public key committed into the contract, secret never stored.
      const pulseKeyBytes = schnorr.getPublicKey(randomBytes(32));
      const pulseKeyHex = bytesToHex(pulseKeyBytes);

      const bound = bindTokenizedPool({
        kind: input.kind,
        strike: BigInt(input.strikeCents),
        limit: BigInt(input.limitCents),
        collateral: input.unitCollateral,
        expiry: BigInt(input.expiry),
        oraclePk: hexToBytes(input.oraclePubkey),
        pulseKey: pulseKeyBytes,
        ctrlId: ctrl.assetId,
        longId: longIssued.assetId,
        shortId: shortIssued.assetId,
        operatorExitDelay: exit,
        serverKey: client.serverKey,
        emulatorKey: client.emulatorKey!,
        hrp,
      });

      const genesisTxid = await wallet.send({
        recipients: [{
          address: bound.poolAddress,
          amount: Number(DUST_SATS),
          assets: [{ assetId: ctrl.assetId, amount: 1n }],
          tapTree: bound.poolScript.encode(),
        }],
      });

      return {
        id: input.id,
        role: input.role,
        kind: input.kind,
        days: input.days,
        strikeCents: input.strikeCents,
        limitCents: input.limitCents,
        unitCollateral: input.unitCollateral.toString(),
        minedSatsPerPh: input.minedSatsPerPh.toString(),
        satsPerPhDay: input.satsPerPhDay,
        expiry: input.expiry,
        operatorExitDelay: Number(exit),
        oraclePubkey: input.oraclePubkey,
        pulseKey: pulseKeyHex,
        ctrlId: ctrl.assetId,
        longId: longIssued.assetId,
        shortId: shortIssued.assetId,
        poolAddress: bound.poolAddress,
        genesisTxid,
        createdAt: Math.floor(Date.now() / 1000),
      };
    },

    async issueUnits(pool: DeployedPool, quantity: bigint): Promise<string> {
      const state = await this.readPoolState(pool);
      if (!state.poolCoin?.prevTx) throw new Error("pool coin unavailable");
      if (state.settledPriceCents !== null) throw new Error("pool already settled");
      const unitCollateral = BigInt(pool.unitCollateral);
      const needed = quantity * unitCollateral + DUST_SATS;
      const spendable = (await wallet.getSpendableVtxos()).filter((c) => (c.assets ?? []).length === 0);
      const sorted = [...spendable].sort((a, b) => b.value - a.value);
      const picked: ExtendedVirtualCoin[] = [];
      let sum = 0n;
      for (const c of sorted) {
        picked.push(c);
        sum += BigInt(c.value);
        if (sum >= needed) break;
      }
      if (sum < needed) throw new Error("desk float short for issue");

      const txPage = await indexer.getVirtualTxs(picked.map((c) => c.txid));
      const prevTxs = virtualTxsById(txPage.txs ?? []);
      const funding = picked.map((c) => {
        const raw = prevTxs.get(c.txid.toLowerCase());
        if (!raw) throw new Error(`prevTx missing for ${c.txid}`);
        const prev = Transaction.fromPSBT(base64.decode(raw));
        return {
          coin: { txid: c.txid, vout: c.vout, value: BigInt(c.value), prevTx: prev.toBytes(true, true) },
          tapLeafScript: deskScript.forfeit(),
          tapTree: deskScript.encode(),
        };
      });

      const bound = boundOf(pool);
      const built = buildPoolIssue({
        pool: {
          script: bound.poolScript,
          coin: { txid: state.poolCoin.txid, vout: state.poolCoin.vout, value: state.poolCoin.value, prevTx: state.poolCoin.prevTx },
        },
        ctrlId: pool.ctrlId,
        longId: pool.longId,
        shortId: pool.shortId,
        unitCollateral,
        quantity,
        funding,
        recipientScript: deskScript.pkScript,
        checkpoint,
      });

      let arkTx = built.arkTx;
      let checkpoints = built.checkpoints;
      arkTx = await identity.sign(arkTx, built.signIndexes);
      checkpoints = await Promise.all(
        checkpoints.map((cp, i) => (built.signIndexes.includes(i) ? identity.sign(cp, [0]) : Promise.resolve(cp))),
      );
      const res = await emulator.submitTx(
        base64.encode(arkTx.toPSBT()),
        checkpoints.map((cp) => base64.encode(cp.toPSBT())),
      );
      const txid = Transaction.fromPSBT(base64.decode(res.signedArkTx)).id;
      await settleEmulatorTx({
        ark,
        identity,
        deskScript,
        txid,
        signedArkTx: res.signedArkTx,
        signedCheckpointTxs: res.signedCheckpointTxs,
        inputs: picked.map((c) => ({ txid: c.txid, vout: c.vout, value: c.value })),
      });
      return txid;
    },

    async burnUnits(pool: DeployedPool, quantity: bigint): Promise<string> {
      const state = await this.readPoolState(pool);
      if (!state.poolCoin?.prevTx) throw new Error("pool coin unavailable");
      const coins = await wallet.getSpendableVtxos();
      const picked = coins.filter(
        (c) => heldAssetAmount([c], pool.longId) > 0n || heldAssetAmount([c], pool.shortId) > 0n,
      );
      if (heldAssetAmount(picked, pool.longId) < quantity || heldAssetAmount(picked, pool.shortId) < quantity) {
        throw new Error("insufficient paired tokens to burn");
      }
      const txPage = await indexer.getVirtualTxs(picked.map((c) => c.txid));
      const prevTxs = virtualTxsById(txPage.txs ?? []);
      const tokenSpends = picked.map((c) => {
        const raw = prevTxs.get(c.txid.toLowerCase());
        if (!raw) throw new Error(`prevTx missing for ${c.txid}`);
        const prev = Transaction.fromPSBT(base64.decode(raw));
        return {
          coin: { txid: c.txid, vout: c.vout, value: BigInt(c.value), prevTx: prev.toBytes(true, true) },
          tapLeafScript: deskScript.forfeit(),
          tapTree: deskScript.encode(),
          assets: c.assets,
        };
      });
      const bound = boundOf(pool);
      const built = buildPoolBurn({
        pool: {
          script: bound.poolScript,
          coin: { txid: state.poolCoin.txid, vout: state.poolCoin.vout, value: state.poolCoin.value, prevTx: state.poolCoin.prevTx },
        },
        ctrlId: pool.ctrlId,
        longId: pool.longId,
        shortId: pool.shortId,
        unitCollateral: BigInt(pool.unitCollateral),
        quantity,
        tokenSpends,
        recipientScript: deskScript.pkScript,
        checkpoint,
      });
      let arkTx = built.arkTx;
      let checkpoints = built.checkpoints;
      arkTx = await identity.sign(arkTx, built.signIndexes);
      checkpoints = await Promise.all(
        checkpoints.map((cp, i) => (built.signIndexes.includes(i) ? identity.sign(cp, [0]) : Promise.resolve(cp))),
      );
      const res = await emulator.submitTx(
        base64.encode(arkTx.toPSBT()),
        checkpoints.map((cp) => base64.encode(cp.toPSBT())),
      );
      const txid = Transaction.fromPSBT(base64.decode(res.signedArkTx)).id;
      await settleEmulatorTx({
        ark,
        identity,
        deskScript,
        txid,
        signedArkTx: res.signedArkTx,
        signedCheckpointTxs: res.signedCheckpointTxs,
        inputs: picked.map((c) => ({ txid: c.txid, vout: c.vout, value: c.value })),
      });
      return txid;
    },

    async deliverTokens(recipientAddress: string, assetId: string, quantity: bigint): Promise<string> {
      return wallet.send({
        recipients: [{
          address: recipientAddress,
          amount: Number(DUST_SATS),
          assets: [{ assetId, amount: quantity }],
        }],
      });
    },

    async deliverSats(recipientAddress: string, sats: bigint): Promise<string> {
      return wallet.send({
        recipients: [{
          address: recipientAddress,
          amount: Number(sats),
        }],
      });
    },

    async readDepositVtxos(scriptHex: string) {
      const page = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true });
      return (page.vtxos ?? []).map((c) => ({
        txid: c.txid,
        vout: c.vout,
        value: BigInt(c.value),
        assets: (c.assets ?? []).map((a) => ({ assetId: a.assetId, amount: BigInt(a.amount) })),
      }));
    },

    async sweepDeposit(input): Promise<string> {
      if (!input.vtxos.length) throw new Error("no vtxos to sweep");
      const dep = deriveOrderDeposit({
        deskSecret,
        orderId: input.orderId,
        serverKey: client.serverKey,
        exit,
        hrp,
      });
      const destAddr = input.toAddress || deskAddress;
      const destScript = ArkAddress.decode(destAddr).pkScript;
      const totalSats = input.vtxos.reduce((s, c) => s + c.value, 0n);

      const assetTotals = new Map<string, { inputs: ReturnType<typeof asset.AssetInput.create>[]; sum: bigint }>();
      input.vtxos.forEach((c, vin) => {
        for (const a of c.assets) {
          if (a.amount <= 0n) continue;
          const entry = assetTotals.get(a.assetId) ?? { inputs: [], sum: 0n };
          entry.inputs.push(asset.AssetInput.create(vin, a.amount));
          entry.sum += a.amount;
          assetTotals.set(a.assetId, entry);
        }
      });

      const arkInputs = input.vtxos.map((c) => asDefaultInput(c, dep.script));
      const { arkTx, checkpoints } = buildOffchainTx(arkInputs, [{ script: destScript, amount: totalSats }], checkpoint);
      if (assetTotals.size > 0) {
        const groups = [...assetTotals.entries()].map(([assetId, data]) =>
          asset.AssetGroup.create(
            asset.AssetId.fromString(assetId),
            null,
            data.inputs,
            [asset.AssetOutput.create(0, data.sum)],
            [],
          ),
        );
        const ext = Extension.create([asset.Packet.create(groups)]).txOut();
        let anchor = -1;
        for (let i = arkTx.outputsLength - 1; i >= 0; i--) {
          const s = arkTx.getOutput(i)?.script;
          if (s && bytesToHex(s) === bytesToHex(P2A.script)) {
            anchor = i;
            break;
          }
        }
        if (anchor >= 0) {
          const last = arkTx.getOutput(anchor)!;
          arkTx.updateOutput(anchor, { script: ext.script, amount: ext.amount });
          arkTx.addOutput({ script: last.script!, amount: last.amount ?? 0n });
        } else {
          arkTx.addOutput({ script: ext.script, amount: ext.amount });
        }
      }

      const signedArk = await dep.identity.sign(arkTx);
      const signedCps = await Promise.all(checkpoints.map((cp) => dep.identity.sign(cp, [0])));
      const submitted = await ark.submitTx(
        base64.encode(signedArk.toPSBT()),
        signedCps.map((cp) => base64.encode(cp.toPSBT())),
      );
      await settleEmulatorTx({
        ark,
        identity: dep.identity,
        deskScript: dep.script,
        txid: submitted.arkTxid,
        signedArkTx: submitted.finalArkTx,
        signedCheckpointTxs: submitted.signedCheckpointTxs,
        inputs: input.vtxos.map((c) => ({ txid: c.txid, vout: c.vout, value: Number(c.value) })),
      });
      return submitted.arkTxid;
    },

    async announcePool(ann: PoolAnnouncement): Promise<void> {
      await deps.announcePool(ann);
    },

    async delegateReboard(pool: DeployedPool): Promise<void> {
      const exec = await deps.getExecutor();
      if (!exec) return;
      const bound = boundOf(pool);
      const tplId = await exec.ensureTemplate("reboard_pool", tokenizedPoolArtifact as arkade.ContractArtifact, reboardPoolTemplate);
      if (tplId) await exec.delegate(reboardPoolDelegation(tplId, bound));
    },
  };
}
