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

import hashpricePositionArtifact from "../contracts/hashprice_position.artifact.json" with { type: "json" };
import {
  DUST_SATS,
  HASHPRICE_POSITION_PROGRAM_ID,
  QUOTE_TTL_S,
} from "../protocol/constants.ts";
import { bindHashpricePosition, payoutVtxo } from "../protocol/contracts.ts";
import { hashpriceSettledSats } from "../protocol/cospend.ts";
import {
  reboardHashpriceDelegation,
  reboardHashpriceSettledTemplate,
  reboardHashpriceTemplate,
  type Executor,
} from "../protocol/executor.ts";
import { reboardHashpricePosition } from "../settle/vault.ts";
import {
  computeHashpriceMark,
  HASHPRICE_FORWARD_SPREAD_BPS,
  hashpricePositionSpec,
  quoteHashpriceBundles,
  type HashpriceBundleSide,
  type NetworkHashprice,
  type PoolTradeAction,
} from "../protocol/hashprice.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import {
  buildHashpriceBurn,
  buildHashpriceIssue,
  heldAssetAmount,
  POOL_UNITS_MAX,
  type HashpricePositionAnnouncement,
} from "../protocol/pool.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";
import { settleEmulatorTx } from "./finalize.ts";

/**
 * Sovereign desk manager for Marco's BTC-denominated 4-leg `HashpricePosition`
 * (`contracts/hashprice_position.ark`):
 * - Maintains one block-range `HashpricePosition` per tenor (default 30d = 4,320 blocks,
 *   90d = 12,960 blocks). One contract serves BOTH sides:
 *     - Protect revenue (`short` bundle): `shortCall + longPut` -> pays `collateral - min(hashprice, collateral)`
 *     - Buy exposure (`long` bundle):     `longCall + shortPut` -> pays `min(hashprice, collateral)`
 * - Bootstraps the control asset + 4 leg assets on Arkade once the desk has float,
 *   delegates reboarding to `executord`, and announces over Nostr NIP-78.
 * - Quotes live Short & Long bundle bid/ask in sats per 1 PH/s, accepts firm 60s
 *   buy/sell orders with deterministic deposit addresses, auto-issues via
 *   `HashpricePosition.issue(q)`, delivers both legs of the bundle in one offchain tx,
 *   and auto-refunds late deposits.
 */

export type DeployedPool = {
  id: string;
  days: number;
  startBlock: number;
  endBlock: number;
  strikeSats: string;
  collateralSats: string;
  satsPerPhDay: number;
  operatorExitDelay: number;
  oraclePubkey: string;
  pulseKey: string;
  ctrlId: string;
  longCallId: string;
  shortCallId: string;
  longPutId: string;
  shortPutId: string;
  poolAddress: string;
  genesisTxid: string;
  createdAt: number;
  announced?: boolean;
  delegated?: boolean;
  delegatedVersion?: number;
  rangeRegistered?: boolean;
};

export type PoolOrderStatus = "waiting" | "minting" | "filled" | "expired" | "refunded";

export type PoolOrder = {
  orderId: string;
  poolId: string;
  days: number;
  startBlock: number;
  endBlock: number;
  /** `"short"` = Protect revenue (`shortCall + longPut`); `"long"` = Buy exposure (`longCall + shortPut`). */
  side: HashpriceBundleSide;
  action: PoolTradeAction;
  quantity: string;
  unitPriceSats: string;
  totalSats: string;
  /** The two leg asset IDs that form this bundle. */
  assetIds: [string, string];
  userAddress: string;
  payAddress: string;
  payScriptHex: string;
  deadline: number;
  createdAt: number;
  status: PoolOrderStatus;
  depositTxid?: string;
  mintTxid?: string;
  fillTxid?: string;
  refundTxid?: string;
  swept?: boolean;
  note?: string;
};

export type PoolSnapshot = {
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
  quote: {
    fairLong: string;
    fairShort: string;
    longBid: string;
    longAsk: string;
    shortBid: string;
    shortAsk: string;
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

const BOOTSTRAP_MIN_SATS = 15_000n;
const LATE_REFUND_WINDOW_S = 24 * 3600;
const FILL_GRACE_S = 30;
const DELIVERY_TIMEOUT_S = 30 * 60;
const EXPIRED_POLL_INTERVAL_S = 60;
const ORDER_RETENTION_S = 7 * 24 * 3600;
const MAX_OPEN_ORDERS = 200;
const MAX_OPEN_ORDERS_PER_ADDRESS = 3;
const ROLL_BUFFER_BLOCKS = 288; // ~2 days before endBlock, open next range
const MIN_TRADE_BLOCKS = 12; // ~2 hours before endBlock, close new orders
/** Bumped whenever the executor template set changes so existing pools re-delegate automatically. */
export const POOL_DELEGATION_VERSION = 2;
/** Renew pool carrier VTXOs directly when within 72h of expiry (inside Mutinynet 6d & Mainnet 29d fee-free windows). */
export const POOL_REBOARD_WINDOW_S = 72 * 3600;
const DELEGATE_RETRY_COOLDOWN_S = 5 * 60;
const REBOARD_RETRY_COOLDOWN_S = 10 * 60;

/** Deterministic per-order private key derived from the desk key so deposits never collide and survive restarts. */
export function orderSecret(deskSecret: Uint8Array, orderId: string): Uint8Array {
  return createHash("sha256")
    .update(deskSecret)
    .update("sovereign-hashprice-order-v1")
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

export function bundleAssetIds(
  pool: Pick<DeployedPool, "longCallId" | "shortCallId" | "longPutId" | "shortPutId">,
  side: HashpriceBundleSide,
): [string, string] {
  return side === "long"
    ? [pool.longCallId, pool.shortPutId]
    : [pool.shortCallId, pool.longPutId];
}

export function announcementOf(pool: DeployedPool, deskPubkey: string): HashpricePositionAnnouncement {
  return {
    v: 1,
    type: "hashprice_position",
    program_id: HASHPRICE_POSITION_PROGRAM_ID,
    pool_id: pool.id,
    days: pool.days,
    start_block: pool.startBlock,
    end_block: pool.endBlock,
    collateral: pool.collateralSats,
    strike: pool.strikeSats,
    operator_exit_delay: pool.operatorExitDelay,
    oracle_pubkey: pool.oraclePubkey,
    pulse_key: pool.pulseKey,
    ctrl_id: pool.ctrlId,
    long_call_id: pool.longCallId,
    short_call_id: pool.shortCallId,
    long_put_id: pool.longPutId,
    short_put_id: pool.shortPutId,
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
  poolCoin: { txid: string; vout: number; value: bigint; expiresAt?: number; prevTx?: Uint8Array } | null;
  potSats: bigint;
  settledHashprice: bigint | null;
};

export type PoolChainAdapter = {
  readPoolState(pool: DeployedPool): Promise<PoolLiveChainState>;
  readDeskInventory(assetIds: readonly string[]): Promise<{ freeSats: bigint; balances: Record<string, bigint> }>;
  bootstrapPool(input: {
    id: string;
    days: number;
    startBlock: number;
    endBlock: number;
    strikeSats: bigint;
    collateralSats: bigint;
    satsPerPhDay: number;
    oraclePubkey: string;
  }): Promise<DeployedPool>;
  issueUnits(pool: DeployedPool, quantity: bigint): Promise<string>;
  burnUnits(pool: DeployedPool, quantity: bigint): Promise<string>;
  deliverBundle(recipientAddress: string, assetIds: readonly [string, string], quantity: bigint): Promise<string>;
  deliverSats(recipientAddress: string, sats: bigint): Promise<string>;
  readDepositVtxos(scriptHex: string): Promise<Array<{ txid: string; vout: number; value: bigint; assets: Array<{ assetId: string; amount: bigint }> }>>;
  sweepDeposit(input: {
    orderId: string;
    toAddress: string;
    vtxos: Array<{ txid: string; vout: number; value: bigint; assets: Array<{ assetId: string; amount: bigint }> }>;
  }): Promise<string>;
  announcePool(ann: HashpricePositionAnnouncement): Promise<void>;
  delegateReboard(pool: DeployedPool): Promise<void>;
  reboardPool?(pool: DeployedPool): Promise<{ commitmentTxid: string; intentId: string } | null>;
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
  getOraclePubkey: () => string | null;
  getSpotCents: () => number | null;
  getHashprice: () => Promise<NetworkHashprice | null>;
  registerAttestationRange?: (startBlock: number, endBlock: number) => Promise<void>;
  isDraining: () => boolean;
  chain: PoolChainAdapter;
  now?: () => number;
};

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export class PoolManager {
  private readonly poolsFile: string;
  private readonly ordersFile: string;
  private readonly cfg: PoolManagerConfig;
  private readonly tenors: number[];
  private readonly maxUnits: bigint;
  private readonly spreadBps: number;
  private pools: DeployedPool[] = [];
  private orders: PoolOrder[] = [];
  private stateCache = new Map<string, { at: number; state: PoolLiveChainState }>();
  private lastExpiredPoll = new Map<string, number>();
  private lastDelegateAttempt = new Map<string, number>();
  private lastReboardAttempt = new Map<string, number>();
  private inventoryCache: { at: number; freeSats: bigint; balances: Record<string, bigint> } | null = null;
  private bootstrapping = false;
  private processingOrders = false;

  constructor(cfg: PoolManagerConfig) {
    this.cfg = cfg;
    this.poolsFile = path.join(cfg.dataDir, "hashprice-pools.json");
    this.ordersFile = path.join(cfg.dataDir, "hashprice-orders.json");
    this.tenors = cfg.tenors?.length ? cfg.tenors : [30, 90];
    this.maxUnits = cfg.maxUnitsPerOrder ?? 1000n;
    this.spreadBps = cfg.spreadBps ?? HASHPRICE_FORWARD_SPREAD_BPS;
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
   * Ensure one 4-leg BTC-denominated `HashpricePosition` exists on Arkade for each
   * configured tenor (30d, 90d) once oracle pubkey, live mainnet hashprice/height,
   * and desk float are available.
   */
  async maintain(): Promise<void> {
    await this.processOrders();
    if (this.bootstrapping || this.cfg.isDraining()) return;
    const oraclePubkey = this.cfg.getOraclePubkey();
    if (!oraclePubkey) return;

    const hashprice = await this.cfg.getHashprice().catch(() => null);
    if (!hashprice || !(hashprice.satsPerPhDay > 0) || !(hashprice.blockHeight > 0)) return;

    const currentBlock = hashprice.blockHeight;
    const active = this.pools.filter(
      (p) => p.oraclePubkey === oraclePubkey && p.endBlock > currentBlock + ROLL_BUFFER_BLOCKS,
    );

    // Announce & delegate any already-deployed pool that missed announcement or needs updated executor templates.
    const now = this.now();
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
    }
    for (const pool of this.pools) {
      if (pool.oraclePubkey !== oraclePubkey) continue;
      const needsDelegation = !pool.delegated || pool.delegatedVersion !== POOL_DELEGATION_VERSION;
      if (needsDelegation) {
        const lastTry = this.lastDelegateAttempt.get(pool.id);
        if (lastTry === undefined || now - lastTry >= DELEGATE_RETRY_COOLDOWN_S) {
          this.lastDelegateAttempt.set(pool.id, now);
          try {
            await this.cfg.chain.delegateReboard(pool);
            pool.delegated = true;
            pool.delegatedVersion = POOL_DELEGATION_VERSION;
            this.lastDelegateAttempt.delete(pool.id);
            dirty = true;
          } catch (err) {
            if (pool.delegated) {
              pool.delegated = false;
              dirty = true;
            }
            console.warn(
              `[pools] delegateReboard ${pool.id} failed:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }
      if (this.cfg.registerAttestationRange && !pool.rangeRegistered) {
        try {
          await this.cfg.registerAttestationRange(pool.startBlock, pool.endBlock);
          pool.rangeRegistered = true;
          dirty = true;
        } catch {
          // Retry next cycle.
        }
      }
      if (this.cfg.chain.reboardPool) {
        const lastReboard = this.lastReboardAttempt.get(pool.id);
        if (lastReboard === undefined || now - lastReboard >= REBOARD_RETRY_COOLDOWN_S) {
          const state = await this.readPoolState(pool).catch(() => null);
          const exp = state?.poolCoin?.expiresAt;
          if (state?.poolCoin && state.settledHashprice === null && typeof exp === "number" && exp - now <= POOL_REBOARD_WINDOW_S) {
            // Re-read uncached chain state before submitting a renewal so we never race a recent settle() or executor renewal.
            const fresh = await this.readPoolState(pool, true).catch(() => null);
            const freshExp = fresh?.poolCoin?.expiresAt;
            if (fresh?.poolCoin && fresh.settledHashprice === null && typeof freshExp === "number" && freshExp - now <= POOL_REBOARD_WINDOW_S) {
              this.lastReboardAttempt.set(pool.id, now);
              try {
                const renewed = await this.cfg.chain.reboardPool(pool);
                if (renewed) {
                  this.stateCache.delete(pool.id);
                  console.log(`[pools] reboarded ${pool.id} commitment=${renewed.commitmentTxid}`);
                }
              } catch (err) {
                console.warn(
                  `[pools] reboard ${pool.id} failed:`,
                  err instanceof Error ? err.message : String(err),
                );
              }
            }
          }
        }
      }
    }
    if (dirty) await this.savePools();

    const missingTenors = this.tenors.filter((days) => !active.some((p) => p.days === days));
    if (!missingTenors.length) return;

    const inv = await this.readInventory(true).catch(() => null);
    if (!inv || inv.freeSats < BOOTSTRAP_MIN_SATS) return;

    this.bootstrapping = true;
    try {
      for (const days of missingTenors) {
        const check = await this.readInventory(true).catch(() => null);
        if (!check || check.freeSats < BOOTSTRAP_MIN_SATS) break;
        const spec = hashpricePositionSpec({
          days,
          currentBlock,
          satsPerPhDay: hashprice.satsPerPhDay,
        });
        const deployed = await this.cfg.chain.bootstrapPool({
          id: spec.id,
          days: spec.days,
          startBlock: spec.startBlock,
          endBlock: spec.endBlock,
          strikeSats: spec.strikeSats,
          collateralSats: spec.collateralSats,
          satsPerPhDay: spec.satsPerPhDay,
          oraclePubkey,
        });
        this.pools.push(deployed);
        await this.savePools();
        try {
          await this.cfg.chain.announcePool(announcementOf(deployed, this.cfg.deskPubkey));
          deployed.announced = true;
        } catch {
          // Retry in maintain().
        }
        try {
          await this.cfg.chain.delegateReboard(deployed);
          deployed.delegated = true;
          deployed.delegatedVersion = POOL_DELEGATION_VERSION;
        } catch (err) {
          this.lastDelegateAttempt.set(deployed.id, now);
          console.warn(
            `[pools] delegateReboard ${deployed.id} failed:`,
            err instanceof Error ? err.message : String(err),
          );
        }
        if (this.cfg.registerAttestationRange) {
          try {
            await this.cfg.registerAttestationRange(deployed.startBlock, deployed.endBlock);
            deployed.rangeRegistered = true;
          } catch {
            // Retry in maintain().
          }
        }
        await this.savePools();
      }
    } catch (err) {
      console.error("hashprice pool bootstrap", err instanceof Error ? err.message : err);
    } finally {
      this.bootstrapping = false;
    }
  }

  private async readInventory(force = false): Promise<{ freeSats: bigint; balances: Record<string, bigint> }> {
    const nowMs = Date.now();
    if (!force && this.inventoryCache && nowMs - this.inventoryCache.at < 8_000) {
      return { freeSats: this.inventoryCache.freeSats, balances: this.inventoryCache.balances };
    }
    const ids = this.pools.flatMap((p) => [p.longCallId, p.shortCallId, p.longPutId, p.shortPutId]);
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
    const oraclePubkey = this.cfg.getOraclePubkey();
    const spotCents = this.cfg.getSpotCents();
    const [hashprice, inv] = await Promise.all([
      this.cfg.getHashprice().catch(() => null),
      this.readInventory().catch(() => ({ freeSats: 0n, balances: {} as Record<string, bigint> })),
    ]);

    const satsPerPhDay = hashprice?.satsPerPhDay ?? 44_000;
    const currentBlock = hashprice?.blockHeight && hashprice.blockHeight > 0 ? hashprice.blockHeight : 978_000;

    const activeByDays = new Map<number, DeployedPool>();
    for (const pool of this.pools) {
      if (oraclePubkey && pool.oraclePubkey !== oraclePubkey) continue;
      if (pool.endBlock > currentBlock - 2016) {
        const prev = activeByDays.get(pool.days);
        if (!prev || pool.endBlock > prev.endBlock) activeByDays.set(pool.days, pool);
      }
    }

    const snapshots: PoolSnapshot[] = [];
    for (const days of this.tenors) {
      const deployed = activeByDays.get(days);
      if (deployed) {
        const chainState = await this.readPoolState(deployed).catch(() => ({
          poolCoin: null,
          potSats: 0n,
          settledHashprice: null,
        }));
        const collateral = BigInt(deployed.collateralSats);
        const strike = BigInt(deployed.strikeSats);
        const issuedUnits = collateral > 0n ? chainState.potSats / collateral : 0n;
        const mark = computeHashpriceMark({
          collateral,
          strike,
          startBlock: BigInt(deployed.startBlock),
          endBlock: BigInt(deployed.endBlock),
          currentBlock: BigInt(currentBlock),
          satsPerPhDay: BigInt(Math.round(satsPerPhDay)),
        });
        const status: PoolSnapshot["status"] = chainState.settledHashprice !== null
          ? "settled"
          : currentBlock >= deployed.endBlock
            ? "awaiting_attestation"
            : "open";
        const q = status === "open"
          ? quoteHashpriceBundles({
              collateral,
              estimatedHashprice: mark.estimatedHashprice,
              spreadBps: this.spreadBps,
            })
          : null;
        const deskLongUnits = minBig(
          inv.balances[deployed.longCallId] ?? 0n,
          inv.balances[deployed.shortPutId] ?? 0n,
        );
        const deskShortUnits = minBig(
          inv.balances[deployed.shortCallId] ?? 0n,
          inv.balances[deployed.longPutId] ?? 0n,
        );
        snapshots.push({
          id: deployed.id,
          days: deployed.days,
          startBlock: deployed.startBlock,
          endBlock: deployed.endBlock,
          blockCount: deployed.endBlock - deployed.startBlock,
          currentBlock,
          blocksElapsed: Number(mark.blocksElapsed),
          blocksLeft: Number(mark.blocksLeft),
          strikeSats: deployed.strikeSats,
          collateralSats: deployed.collateralSats,
          satsPerPhDay: Math.round(satsPerPhDay),
          accruedHashprice: mark.accruedHashprice.toString(),
          estimatedHashprice: mark.estimatedHashprice.toString(),
          live: true,
          status,
          poolAddress: deployed.poolAddress,
          oraclePubkey: deployed.oraclePubkey,
          pulseKey: deployed.pulseKey,
          ctrlId: deployed.ctrlId,
          longCallId: deployed.longCallId,
          shortCallId: deployed.shortCallId,
          longPutId: deployed.longPutId,
          shortPutId: deployed.shortPutId,
          genesisTxid: deployed.genesisTxid,
          operatorExitDelay: deployed.operatorExitDelay,
          potSats: chainState.potSats.toString(),
          issuedUnits: issuedUnits.toString(),
          deskLongUnits: deskLongUnits.toString(),
          deskShortUnits: deskShortUnits.toString(),
          settledHashprice: chainState.settledHashprice !== null ? chainState.settledHashprice.toString() : null,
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
        });
        continue;
      }

      // Indicative preview while the desk awaits float.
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
        spreadBps: this.spreadBps,
      });
      snapshots.push({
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
        oraclePubkey,
        pulseKey: null,
        ctrlId: null,
        longCallId: null,
        shortCallId: null,
        longPutId: null,
        shortPutId: null,
        genesisTxid: null,
        operatorExitDelay: Number(this.cfg.exit),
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
      });
    }

    return {
      network: this.cfg.network,
      deskPubkey: this.cfg.deskPubkey,
      oraclePubkey,
      draining: this.cfg.isDraining(),
      spreadBps: this.spreadBps,
      spotCents,
      hashprice,
      pools: snapshots,
    };
  }

  /** Create a 60-second firm Buy or Sell order for a Short (`shortCall + longPut`) or Long (`longCall + shortPut`) bundle. */
  async createOrder(input: {
    poolId: string;
    side: HashpriceBundleSide;
    action: PoolTradeAction;
    quantity: bigint;
    userAddress: string;
  }): Promise<{ ok: true; order: PoolOrder } | { ok: false; status: number; error: string }> {
    if (this.cfg.isDraining()) return { ok: false, status: 503, error: "Desk is currently draining." };
    const now = this.now();
    const cleanAddress = input.userAddress.trim();
    let openCount = 0;
    let addrOpenCount = 0;
    for (const o of this.orders) {
      if (o.status !== "waiting" || o.deadline <= now) continue;
      openCount += 1;
      if (o.userAddress === cleanAddress) addrOpenCount += 1;
    }
    if (addrOpenCount >= MAX_OPEN_ORDERS_PER_ADDRESS) {
      return { ok: false, status: 429, error: "Too many open quotes for this wallet. Let one lapse first." };
    }
    if (openCount >= MAX_OPEN_ORDERS) return { ok: false, status: 429, error: "Too many open quotes. Try again shortly." };

    if (input.quantity <= 0n || input.quantity > this.maxUnits || input.quantity > POOL_UNITS_MAX) {
      return { ok: false, status: 400, error: `Quantity must be between 1 and ${this.maxUnits} PH/s.` };
    }
    let decoded: ArkAddress;
    try {
      decoded = ArkAddress.decode(cleanAddress);
    } catch {
      return { ok: false, status: 400, error: "Invalid wallet address." };
    }
    if (decoded.hrp !== this.cfg.hrp) {
      return { ok: false, status: 400, error: `Address must be for ${this.cfg.network} (${this.cfg.hrp}1...).` };
    }
    const pool = this.pools.find((p) => p.id === input.poolId);
    const hashprice = await this.cfg.getHashprice().catch(() => null);
    if (!pool) {
      const isPreviewPool = Boolean(
        hashprice
        && hashprice.satsPerPhDay > 0
        && hashprice.blockHeight > 0
        && this.tenors.some(
          (days) => hashpricePositionSpec({ days, currentBlock: hashprice.blockHeight, satsPerPhDay: hashprice.satsPerPhDay }).id === input.poolId,
        ),
      );
      if (isPreviewPool) {
        return { ok: false, status: 409, error: "This pool is awaiting desk funding before live trading opens." };
      }
      return { ok: false, status: 404, error: "Unknown pool." };
    }

    if (!hashprice || !(hashprice.satsPerPhDay > 0) || !(hashprice.blockHeight > 0)) {
      return { ok: false, status: 503, error: "Bitcoin hashprice feed unavailable." };
    }
    if (hashprice.blockHeight >= pool.endBlock - MIN_TRADE_BLOCKS) {
      return { ok: false, status: 409, error: "This block range is closing for settlement." };
    }

    const state = await this.readPoolState(pool, true).catch(() => null);
    if (!state?.poolCoin) return { ok: false, status: 503, error: "Pool coin unavailable on indexer." };
    if (state.settledHashprice !== null) return { ok: false, status: 409, error: "This pool is already settled." };

    const collateral = BigInt(pool.collateralSats);
    const strike = BigInt(pool.strikeSats);
    const mark = computeHashpriceMark({
      collateral,
      strike,
      startBlock: BigInt(pool.startBlock),
      endBlock: BigInt(pool.endBlock),
      currentBlock: BigInt(hashprice.blockHeight),
      satsPerPhDay: BigInt(Math.round(hashprice.satsPerPhDay)),
    });
    const quote = quoteHashpriceBundles({
      collateral,
      estimatedHashprice: mark.estimatedHashprice,
      spreadBps: this.spreadBps,
    });
    if (!quote) return { ok: false, status: 503, error: "Unable to price this pool right now." };

    const unitPrice = input.side === "long"
      ? (input.action === "buy" ? quote.longAsk : quote.longBid)
      : (input.action === "buy" ? quote.shortAsk : quote.shortBid);
    const totalSats = unitPrice * input.quantity;
    if (totalSats <= DUST_SATS) {
      return { ok: false, status: 400, error: "Order total is below the 330-sat minimum." };
    }

    const assetIds = bundleAssetIds(pool, input.side);
    const inv = await this.readInventory(true).catch(() => null);
    if (!inv) return { ok: false, status: 503, error: "Desk inventory unavailable." };

    if (input.action === "buy") {
      const haveBundles = minBig(inv.balances[assetIds[0]] ?? 0n, inv.balances[assetIds[1]] ?? 0n);
      const needMint = input.quantity > haveBundles ? input.quantity - haveBundles : 0n;
      const needFloat = needMint * collateral + (needMint > 0n ? DUST_SATS * 2n : DUST_SATS);
      if (inv.freeSats < needFloat) {
        return { ok: false, status: 503, error: "Desk float is currently insufficient to mint these units." };
      }
    } else if (inv.freeSats < totalSats) {
      return { ok: false, status: 503, error: "Desk float is currently insufficient to buy back these units." };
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
      days: pool.days,
      startBlock: pool.startBlock,
      endBlock: pool.endBlock,
      side: input.side,
      action: input.action,
      quantity: input.quantity.toString(),
      unitPriceSats: unitPrice.toString(),
      totalSats: totalSats.toString(),
      assetIds,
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

  listOrders(userAddress?: string, opts?: { allowAll?: boolean }): PoolOrder[] {
    const clean = userAddress?.trim();
    if (!clean && !opts?.allowAll) return [];
    const list = clean ? this.orders.filter((o) => o.userAddress === clean) : this.orders;
    return [...list].sort((a, b) => b.createdAt - a.createdAt).slice(0, 100);
  }

  /**
   * Poll active & recoverable orders: fill funded `waiting` orders, retry or refund
   * interrupted `minting` orders, retry pending desk sweeps on `filled` orders, refund
   * late deposits within `LATE_REFUND_WINDOW_S`, throttle expired polling, and prune history.
   */
  async processOrders(): Promise<void> {
    if (this.processingOrders) return;
    this.processingOrders = true;
    try {
      const now = this.now();
      let changed = false;

      const trySweepToDesk = async (
        order: PoolOrder,
        vtxos: Array<{ txid: string; vout: number; value: bigint; assets: Array<{ assetId: string; amount: bigint }> }>,
      ) => {
        if (vtxos.length === 0) {
          order.swept = true;
          changed = true;
          return;
        }
        try {
          await this.cfg.chain.sweepDeposit({ orderId: order.orderId, toAddress: "", vtxos });
          order.swept = true;
          changed = true;
        } catch {
          // Retry on a subsequent cycle inside LATE_REFUND_WINDOW_S.
        }
      };

      for (const order of this.orders) {
        if (order.status === "refunded") continue;

        if (order.status === "filled") {
          if (order.swept || now > order.deadline + LATE_REFUND_WINDOW_S) continue;
          const last = this.lastExpiredPoll.get(order.orderId);
          if (last !== undefined && now - last < EXPIRED_POLL_INTERVAL_S) continue;
          this.lastExpiredPoll.set(order.orderId, now);
          const vtxos = await this.cfg.chain.readDepositVtxos(order.payScriptHex).catch(() => null);
          if (vtxos !== null) {
            await trySweepToDesk(order, vtxos);
            if (order.swept) this.lastExpiredPoll.delete(order.orderId);
          }
          continue;
        }

        if (order.status === "expired") {
          if (now > order.deadline + LATE_REFUND_WINDOW_S) {
            this.lastExpiredPoll.delete(order.orderId);
            continue;
          }
          const last = this.lastExpiredPoll.get(order.orderId);
          if (last !== undefined && now - last < EXPIRED_POLL_INTERVAL_S) continue;
          this.lastExpiredPoll.set(order.orderId, now);
        }

        const vtxos = await this.cfg.chain.readDepositVtxos(order.payScriptHex).catch(() => []);
        const totalDepositSats = vtxos.reduce((s, c) => s + c.value, 0n);
        const leg0Amt = heldAssetAmount(vtxos, order.assetIds[0]);
        const leg1Amt = heldAssetAmount(vtxos, order.assetIds[1]);

        if (order.status === "minting") {
          const qty = BigInt(order.quantity);
          const pool = this.pools.find((p) => p.id === order.poolId);
          if (!pool) {
            order.status = "expired";
            order.note = "pool unavailable; refunding deposit";
            changed = true;
          } else {
            const inv = await this.readInventory(true).catch(() => null);
            const haveBundles = inv
              ? minBig(inv.balances[order.assetIds[0]] ?? 0n, inv.balances[order.assetIds[1]] ?? 0n)
              : 0n;
            let readyToDeliver = inv !== null && haveBundles >= qty;

            if (inv !== null && !readyToDeliver) {
              if (!order.mintTxid && now <= order.deadline + FILL_GRACE_S) {
                const needMint = qty - haveBundles;
                try {
                  order.mintTxid = await this.cfg.chain.issueUnits(pool, needMint);
                  changed = true;
                  await this.saveOrders();
                  readyToDeliver = true;
                } catch (err) {
                  order.note = err instanceof Error ? err.message : "mint failed";
                  order.status = "expired";
                  changed = true;
                  await this.saveOrders();
                }
              } else if (!order.mintTxid && now > order.deadline + FILL_GRACE_S) {
                order.note = "mint did not complete in time; refunding deposit";
                order.status = "expired";
                changed = true;
                await this.saveOrders();
              } else if (now > order.deadline + DELIVERY_TIMEOUT_S) {
                order.note = "delivery timed out; refunding deposit";
                order.status = "expired";
                changed = true;
                await this.saveOrders();
              } else {
                continue;
              }
            }

            if (readyToDeliver && order.status === "minting") {
              try {
                const fillTxid = await this.cfg.chain.deliverBundle(order.userAddress, order.assetIds, qty);
                order.status = "filled";
                order.fillTxid = fillTxid;
                order.note = undefined;
                changed = true;
                await this.saveOrders();
                await trySweepToDesk(order, vtxos);
                continue;
              } catch (err) {
                order.note = err instanceof Error ? err.message : "delivery failed";
                if (now > order.deadline + DELIVERY_TIMEOUT_S) {
                  order.status = "expired";
                }
                changed = true;
                await this.saveOrders();
                if (order.status === "minting") continue;
              }
            } else if (order.status === "minting") {
              continue;
            }
          }
        }

        if (order.status === "waiting" && now <= order.deadline + FILL_GRACE_S) {
          const qty = BigInt(order.quantity);
          const totalSats = BigInt(order.totalSats);
          const pool = this.pools.find((p) => p.id === order.poolId);
          if (!pool) continue;

          if (order.action === "buy" && totalDepositSats >= totalSats) {
            order.depositTxid = vtxos[0]?.txid;
            const inv = await this.readInventory(true).catch(() => null);
            const haveBundles = inv
              ? minBig(inv.balances[order.assetIds[0]] ?? 0n, inv.balances[order.assetIds[1]] ?? 0n)
              : 0n;
            const needMint = qty > haveBundles ? qty - haveBundles : 0n;
            if (needMint > 0n) {
              order.status = "minting";
              changed = true;
              await this.saveOrders();
              try {
                order.mintTxid = await this.cfg.chain.issueUnits(pool, needMint);
                await this.saveOrders();
              } catch (err) {
                order.note = err instanceof Error ? err.message : "mint failed";
                order.status = "expired";
                await this.saveOrders();
                continue;
              }
            }
            try {
              const fillTxid = await this.cfg.chain.deliverBundle(order.userAddress, order.assetIds, qty);
              order.status = "filled";
              order.fillTxid = fillTxid;
              order.note = undefined;
              changed = true;
              await this.saveOrders();
              await trySweepToDesk(order, vtxos);
            } catch (err) {
              order.note = err instanceof Error ? err.message : "delivery failed";
              changed = true;
            }
          } else if (order.action === "sell" && leg0Amt >= qty && leg1Amt >= qty) {
            order.depositTxid = vtxos[0]?.txid;
            try {
              const fillTxid = await this.cfg.chain.deliverSats(order.userAddress, totalSats);
              order.status = "filled";
              order.fillTxid = fillTxid;
              order.note = undefined;
              changed = true;
              await this.saveOrders();
              await trySweepToDesk(order, vtxos);
            } catch (err) {
              order.note = err instanceof Error ? err.message : "payout failed";
              changed = true;
            }
          }
          continue;
        }

        if (order.status === "waiting" && now > order.deadline + FILL_GRACE_S) {
          order.status = "expired";
          this.lastExpiredPoll.set(order.orderId, now);
          changed = true;
        }

        if (order.status === "expired" && now <= order.deadline + LATE_REFUND_WINDOW_S && vtxos.length > 0 && totalDepositSats >= DUST_SATS) {
          try {
            const refundTxid = await this.cfg.chain.sweepDeposit({
              orderId: order.orderId,
              toAddress: order.userAddress,
              vtxos,
            });
            order.status = "refunded";
            order.refundTxid = refundTxid;
            order.note = "Deposit arrived after deadline and was returned.";
            this.lastExpiredPoll.delete(order.orderId);
            changed = true;
          } catch (err) {
            order.note = err instanceof Error ? err.message : "refund pending";
          }
        }
      }

      const before = this.orders.length;
      const kept: PoolOrder[] = [];
      for (const o of this.orders) {
        if (now - o.createdAt < ORDER_RETENTION_S || o.status === "waiting" || o.status === "minting") {
          kept.push(o);
        } else {
          this.lastExpiredPoll.delete(o.orderId);
        }
      }
      this.orders = kept;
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
  announcePool: (ann: HashpricePositionAnnouncement) => Promise<void>;
  getExecutor: () => Promise<Executor | undefined>;
}): PoolChainAdapter {
  const { wallet, client, ark, indexer, emulator, checkpoint, identity, deskSecret, deskAddress, deskScript, hrp, exit } = deps;

  function boundOf(pool: DeployedPool) {
    return bindHashpricePosition({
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
      if (!poolCoin) return { poolCoin: null, potSats: 0n, settledHashprice: null };
      const page = await indexer.getVirtualTxs([poolCoin.txid]);
      const raw = virtualTxsById(page.txs ?? []).get(poolCoin.txid.toLowerCase());
      const prev = raw ? Transaction.fromPSBT(base64.decode(raw)) : undefined;
      const settledHashprice = prev ? hashpriceSettledSats(prev) : null;
      const val = BigInt(poolCoin.value);
      const rawExpiry = poolCoin.expiresAt;
      const expiresAt = rawExpiry instanceof Date
        ? Math.floor(rawExpiry.getTime() / 1000)
        : typeof rawExpiry === "number" && Number.isFinite(rawExpiry)
          ? Math.floor(rawExpiry > 1e12 ? rawExpiry / 1000 : rawExpiry)
          : undefined;
      return {
        poolCoin: {
          txid: poolCoin.txid,
          vout: poolCoin.vout,
          value: val,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          prevTx: prev ? prev.toBytes(true, true) : undefined,
        },
        potSats: val > DUST_SATS ? val - DUST_SATS : 0n,
        settledHashprice,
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

      const legs: string[] = [];
      for (let i = 0; i < 4; i++) {
        const issued = await wallet.assetManager.issue({ amount: 1n, controlAssetId: ctrl.assetId });
        await waitForAsset(issued.assetId, 1n);
        await wallet.assetManager.burn({ assetId: issued.assetId, amount: 1n });
        await waitForBurned(issued.assetId, ctrl.assetId);
        legs.push(issued.assetId);
      }
      const [longCallId, shortCallId, longPutId, shortPutId] = legs as [string, string, string, string];

      // Fresh PULSE key: public key committed into the contract, secret never stored.
      const pulseKeyBytes = schnorr.getPublicKey(randomBytes(32));
      const pulseKeyHex = bytesToHex(pulseKeyBytes);

      const bound = bindHashpricePosition({
        startBlock: BigInt(input.startBlock),
        endBlock: BigInt(input.endBlock),
        collateral: input.collateralSats,
        strike: input.strikeSats,
        oraclePk: hexToBytes(input.oraclePubkey),
        pulseKey: pulseKeyBytes,
        ctrlId: ctrl.assetId,
        longCallId,
        shortCallId,
        longPutId,
        shortPutId,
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
        days: input.days,
        startBlock: input.startBlock,
        endBlock: input.endBlock,
        strikeSats: input.strikeSats.toString(),
        collateralSats: input.collateralSats.toString(),
        satsPerPhDay: input.satsPerPhDay,
        operatorExitDelay: Number(exit),
        oraclePubkey: input.oraclePubkey,
        pulseKey: pulseKeyHex,
        ctrlId: ctrl.assetId,
        longCallId,
        shortCallId,
        longPutId,
        shortPutId,
        poolAddress: bound.poolAddress,
        genesisTxid,
        createdAt: Math.floor(Date.now() / 1000),
      };
    },

    async issueUnits(pool: DeployedPool, quantity: bigint): Promise<string> {
      const state = await this.readPoolState(pool);
      if (!state.poolCoin?.prevTx) throw new Error("pool coin unavailable");
      if (state.settledHashprice !== null) throw new Error("pool already settled");
      const collateral = BigInt(pool.collateralSats);
      const needed = quantity * collateral + DUST_SATS;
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
      const built = buildHashpriceIssue({
        pool: {
          script: bound.poolScript,
          coin: { txid: state.poolCoin.txid, vout: state.poolCoin.vout, value: state.poolCoin.value, prevTx: state.poolCoin.prevTx },
        },
        ctrlId: pool.ctrlId,
        longCallId: pool.longCallId,
        shortCallId: pool.shortCallId,
        longPutId: pool.longPutId,
        shortPutId: pool.shortPutId,
        collateral,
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
      const legIds = [pool.longCallId, pool.shortCallId, pool.longPutId, pool.shortPutId];
      const coins = await wallet.getSpendableVtxos();
      const picked = coins.filter((c) => legIds.some((id) => heldAssetAmount([c], id) > 0n));
      for (const id of legIds) {
        if (heldAssetAmount(picked, id) < quantity) throw new Error("insufficient 4-leg tokens to burn");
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
      const built = buildHashpriceBurn({
        pool: {
          script: bound.poolScript,
          coin: { txid: state.poolCoin.txid, vout: state.poolCoin.vout, value: state.poolCoin.value, prevTx: state.poolCoin.prevTx },
        },
        ctrlId: pool.ctrlId,
        longCallId: pool.longCallId,
        shortCallId: pool.shortCallId,
        longPutId: pool.longPutId,
        shortPutId: pool.shortPutId,
        collateral: BigInt(pool.collateralSats),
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

    async deliverBundle(recipientAddress: string, assetIds: readonly [string, string], quantity: bigint): Promise<string> {
      return wallet.send({
        recipients: [{
          address: recipientAddress,
          amount: Number(DUST_SATS),
          assets: [
            { assetId: assetIds[0], amount: quantity },
            { assetId: assetIds[1], amount: quantity },
          ],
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

    async announcePool(ann: HashpricePositionAnnouncement): Promise<void> {
      await deps.announcePool(ann);
    },

    async delegateReboard(pool: DeployedPool): Promise<void> {
      const exec = await deps.getExecutor();
      if (!exec) throw new Error("executor unavailable");
      const bound = boundOf(pool);
      const artifact = hashpricePositionArtifact as arkade.ContractArtifact;
      const unsettledTpl = await exec.ensureTemplate("reboard_hashprice", artifact, reboardHashpriceTemplate);
      if (!unsettledTpl) throw new Error("failed to register reboard_hashprice template");
      if (!(await exec.delegate(reboardHashpriceDelegation(unsettledTpl, bound)))) {
        throw new Error("failed to delegate reboard_hashprice");
      }
      const settledTpl = await exec.ensureTemplate(
        "reboard_hashprice_settled",
        artifact,
        reboardHashpriceSettledTemplate,
      );
      if (!settledTpl) throw new Error("failed to register reboard_hashprice_settled template");
      if (!(await exec.delegate(reboardHashpriceDelegation(settledTpl, bound)))) {
        throw new Error("failed to delegate reboard_hashprice_settled");
      }
    },

    async reboardPool(pool: DeployedPool): Promise<{ commitmentTxid: string; intentId: string } | null> {
      const res = await reboardHashpricePosition({
        client,
        terms: {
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
          serverKey: client.serverKey,
          emulatorKey: client.emulatorKey!,
          hrp,
        },
        signal: AbortSignal.timeout(90_000),
      });
      return res.result === "reboarded" ? { commitmentTxid: res.commitmentTxid, intentId: res.intentId } : null;
    },
  };
}
