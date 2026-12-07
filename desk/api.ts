import { buildOptionChain, type OptionChainSnapshot } from "../protocol/chain.ts";
import {
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_VAULT_V1_PROGRAM_ID,
  type OptionKind,
  type OptionSide,
} from "../protocol/constants.ts";
import type { SurfacePoint } from "../protocol/deribit.ts";
import { parseWire } from "../protocol/messages.ts";
import type { QuoteRow } from "./book.ts";
import { processRfqRequest, type RfqHandlerContext } from "./rfq-handler.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const P2TR_SCRIPT = /^5120[0-9a-f]{64}$/;
const CHAIN_CACHE_TTL_MS = 5_000;
const DEFAULT_RENEWAL_WINDOW_S = 86_400;
const REBOARD_COOLDOWN_MS = 60_000;
const ACTION_COOLDOWN_MS = 15_000;
const COOLDOWN_MAX_ENTRIES = 5_000;

export type ApiResponse = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

export type VaultCoinView = {
  txid: string;
  vout: number;
  value: string;
  expiresAt: number | null;
  inRenewalWindow: boolean;
};

export type DeskInfoPayload = {
  network: string;
  hrp: string;
  deskPubkey: string;
  oraclePubkey: string | null;
  backupPubkey: string;
  serverKey: string;
  emulatorKey: string;
  executorUrl: string | null;
  arkUrl: string;
  relays: string[];
  allowedKinds: readonly OptionKind[];
  allowedSides: readonly OptionSide[];
  limits: {
    collateralMin: string;
    collateralMax: string;
    qMax: string;
    minTenorS: number;
    maxTenorS: number;
  };
  spreadBps: number;
  closeSpreadBps: number;
  maxBuilderFeeBps: number;
  supportedPrograms: {
    vault: readonly string[];
    intent: readonly string[];
  };
  renewalWindowS: number;
  draining: boolean;
  oracleStale: boolean;
  spotCents: string | null;
};

export type DeskApiDeps = {
  nowMs?: () => number;
  renewalWindowS?: number;
  getInfo: () => DeskInfoPayload;
  getChainInputs: () => Promise<
    | { ok: true; spotCents: number; points: SurfacePoint[]; spreadBps: number; volOverride: number | null; minTenorS: number; maxTenorS: number }
    | { ok: false; status: number; error: string }
  >;
  fetchOraclePrices: (query: URLSearchParams) => Promise<{ status: number; body: unknown }>;
  fetchOracleFixing: (expiry: string) => Promise<{ status: number; body: unknown }>;
  rfqCtx: () => RfqHandlerContext;
  getVaultCoin?: (row: QuoteRow, nowS: number) => Promise<VaultCoinView | null>;
  reboardPosition: (row: QuoteRow, nowS: number) => Promise<ApiResponse>;
  settlePosition: (row: QuoteRow, nowS: number) => Promise<ApiResponse>;
  refundPosition: (row: QuoteRow, nowS: number) => Promise<ApiResponse>;
  /** PR 3 hooks (optional until cooperative close is wired). */
  onCloseRfq?: (body: unknown, callerKey: string) => Promise<ApiResponse>;
  onCloseExecute?: (closeId: string, body: unknown, callerKey: string) => Promise<ApiResponse>;
  /** PR 4 hooks (optional until batch intent quoting is wired). */
  onBatchRfq?: (body: unknown, callerKey: string) => Promise<ApiResponse>;
  onBatchStatus?: (batchId: string) => Promise<ApiResponse>;
};

export type DeskApiRequest = {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  callerKey: string;
  isAdmin?: boolean;
  readBody: (maxBytes: number) => Promise<unknown>;
};

function takeCooldown(map: Map<string, number>, key: string, nowMs: number, windowMs: number): boolean {
  const prev = map.get(key);
  if (prev !== undefined && nowMs - prev < windowMs) return false;
  if (prev !== undefined) map.delete(key);
  if (map.size >= COOLDOWN_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, nowMs);
  return true;
}

function rfqStatusView(row: QuoteRow) {
  return {
    v: 1,
    type: "rfq_status",
    rfq_id: row.rfqId,
    status: row.status,
    side: row.side,
    kind: row.kind,
    collateral: row.collateral,
    premium: row.premium,
    strike: row.strike,
    limit: row.limit,
    expiry: row.expiry,
    deadline: row.deadline,
    valid_until: row.validUntil,
    intent_address: row.intentAddress,
    vault_address: row.vaultAddress,
    vault_program_id: row.programId ?? OPTION_VAULT_V1_PROGRAM_ID,
    intent_program_id: row.intentProgramId ?? OPTION_INTENT_V1_PROGRAM_ID,
    fill_txid: row.fillTxid ?? null,
    close_txid: row.closeTxid ?? null,
    ...(row.builderFee && row.builderPkScript && row.builderFeeBps
      ? {
          builder: {
            fee_bps: row.builderFeeBps,
            fee_sats: row.builderFee,
            pk_script: row.builderPkScript,
          },
        }
      : {}),
    ...(row.batchId ? { batch_id: row.batchId } : {}),
  };
}

function positionView(row: QuoteRow, vaultCoin: VaultCoinView | null) {
  const userPubkey = row.side === 0 ? row.writerPubkey : row.holderPubkey;
  const userPkScript = row.side === 0 ? row.writerPkScript : row.holderPkScript;
  return {
    rfq_id: row.rfqId,
    status: row.status,
    program_id: row.programId ?? OPTION_VAULT_V1_PROGRAM_ID,
    side: row.side,
    kind: row.kind,
    collateral: row.collateral,
    premium: row.premium,
    strike: row.strike,
    limit: row.limit,
    expiry: row.expiry,
    exit: row.exit,
    void_after: row.voidAfter,
    fallback_delay: row.fallbackDelay,
    final_exit_delay: row.finalExitDelay,
    user_pubkey: userPubkey,
    user_pk_script: userPkScript,
    writer_pubkey: row.writerPubkey,
    writer_pk_script: row.writerPkScript,
    holder_pubkey: row.holderPubkey,
    holder_pk_script: row.holderPkScript,
    oracle_pubkey: row.oraclePubkey,
    backup_pubkey: row.backupPubkey,
    vault_address: row.vaultAddress,
    fill_txid: row.fillTxid ?? null,
    close_txid: row.closeTxid ?? null,
    ...(row.batchId ? { batch_id: row.batchId } : {}),
    vault_coin: vaultCoin,
  };
}

/**
 * Stateless REST `/v1/*` API router mounted on the loopback desk server and proxied
 * publicly at `/api/v1/*` by `scripts/server.mjs`.
 */
export function createDeskApiHandler(deps: DeskApiDeps) {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const renewalWindowS = deps.renewalWindowS ?? DEFAULT_RENEWAL_WINDOW_S;
  let cachedChain: { at: number; snapshot: OptionChainSnapshot } | null = null;
  const reboardCooldowns = new Map<string, number>();
  const settleCooldowns = new Map<string, number>();
  const refundCooldowns = new Map<string, number>();

  async function handleChain(searchParams: URLSearchParams): Promise<ApiResponse> {
    // Reject caller-supplied sizing/spread params so the normalized 1-BTC chain stays strictly cacheable.
    if (searchParams.has("collateral") || searchParams.has("spread") || searchParams.has("spreadBps")) {
      return {
        status: 400,
        body: { error: "chain is normalized to 1 BTC; scale locally" },
      };
    }
    const rawExpiry = searchParams.get("expiry")?.trim() ?? "";
    const tMs = nowMs();
    const nowS = Math.floor(tMs / 1000);
    let expiryFilter: number | undefined;
    if (rawExpiry) {
      if (!/^[1-9][0-9]{0,11}$/.test(rawExpiry)) {
        return { status: 400, body: { error: "invalid expiry" } };
      }
      const parsedExp = Number(rawExpiry);
      if (parsedExp > 4_000_000_000 || parsedExp > nowS + 2 * 365 * 86_400) {
        return { status: 400, body: { error: "invalid expiry" } };
      }
      expiryFilter = parsedExp;
    }
    // Cache a single normalized "all" snapshot and slice `?expiry=` against listed expiries so
    // arbitrary expiry parameters can never force extra chain rebuilds or bypass the 5s cache.
    let allSnapshot: OptionChainSnapshot;
    if (cachedChain && tMs - cachedChain.at < CHAIN_CACHE_TTL_MS) {
      allSnapshot = cachedChain.snapshot;
    } else {
      const inputs = await deps.getChainInputs();
      if (!inputs.ok) {
        return { status: inputs.status, body: { error: inputs.error } };
      }
      allSnapshot = buildOptionChain({
        spotCents: inputs.spotCents,
        points: inputs.points,
        now: nowS,
        spreadBps: inputs.spreadBps,
        volOverride: inputs.volOverride,
        minTenorS: inputs.minTenorS,
        maxTenorS: inputs.maxTenorS,
      });
      cachedChain = { at: tMs, snapshot: allSnapshot };
    }
    if (expiryFilter !== undefined) {
      const match = allSnapshot.expiries.find((e) => e.expiry === expiryFilter);
      if (!match) {
        return { status: 400, body: { error: "unknown expiry" } };
      }
      return {
        status: 200,
        body: { ...allSnapshot, expiries: [match] },
        headers: { "cache-control": "public, max-age=5" },
      };
    }
    return {
      status: 200,
      body: allSnapshot,
      headers: { "cache-control": "public, max-age=5" },
    };
  }

  return async function handle(req: DeskApiRequest): Promise<ApiResponse | null> {
    const { method, pathname, searchParams, callerKey } = req;
    if (!pathname.startsWith("/v1/")) return null;

    if (method === "GET" && pathname === "/v1/info") {
      return { status: 200, body: deps.getInfo() };
    }

    if (method === "GET" && pathname === "/v1/chain") {
      return handleChain(searchParams);
    }

    if (method === "GET" && pathname === "/v1/oracle/prices") {
      const q = new URLSearchParams();
      for (const name of ["from", "to", "limit"]) {
        const val = searchParams.get(name)?.trim();
        if (val !== undefined && val !== "") {
          if (!/^[0-9]{1,12}$/.test(val)) return { status: 400, body: { error: `invalid ${name}` } };
          q.set(name, val);
        }
      }
      return deps.fetchOraclePrices(q);
    }

    if (method === "GET" && pathname === "/v1/oracle/fixing") {
      const expiry = searchParams.get("expiry")?.trim() ?? "";
      if (!/^[0-9]{1,12}$/.test(expiry)) {
        return { status: 400, body: { error: "expiry required" } };
      }
      return deps.fetchOracleFixing(expiry);
    }

    if (method === "POST" && pathname === "/v1/rfq") {
      let raw: unknown;
      try {
        raw = await req.readBody(16_384);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      const parsed = parseWire(raw);
      if (!parsed || parsed.type !== "rfq_request") {
        const rfqId = raw && typeof raw === "object" && typeof (raw as { rfq_id?: unknown }).rfq_id === "string"
          ? (raw as { rfq_id: string }).rfq_id
          : "";
        return {
          status: 400,
          body: HEX64.test(rfqId)
            ? { v: 1, type: "rfq_refusal", rfq_id: rfqId, reason: "invalid request" }
            : { error: "invalid rfq_request" },
        };
      }
      const outcome = await processRfqRequest(deps.rfqCtx(), parsed, callerKey, "http");
      if (!outcome.ok) {
        return {
          status: outcome.httpStatus,
          body: { v: 1, type: "rfq_refusal", rfq_id: parsed.rfq_id, reason: outcome.reason },
        };
      }
      return { status: 200, body: outcome.quote };
    }

    if (method === "POST" && pathname === "/v1/rfq/batch") {
      if (!deps.onBatchRfq) return { status: 501, body: { error: "batch rfq not enabled" } };
      let raw: unknown;
      try {
        raw = await req.readBody(16_384);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      return deps.onBatchRfq(raw, callerKey);
    }

    const batchMatch = /^\/v1\/rfq\/batch\/([0-9a-f]{64})$/.exec(pathname);
    if (method === "GET" && batchMatch) {
      if (!deps.onBatchStatus) return { status: 501, body: { error: "batch rfq not enabled" } };
      return deps.onBatchStatus(batchMatch[1]!);
    }

    const rfqMatch = /^\/v1\/rfq\/([0-9a-f]{64})$/.exec(pathname);
    if (method === "GET" && rfqMatch) {
      const row = deps.rfqCtx().book.get(rfqMatch[1]!);
      if (!row) return { status: 404, body: { error: "rfq not found" } };
      return { status: 200, body: rfqStatusView(row) };
    }

    if (method === "GET" && pathname === "/v1/positions") {
      const pubkey = searchParams.get("pubkey")?.trim().toLowerCase() ?? "";
      const script = searchParams.get("script")?.trim().toLowerCase() ?? "";
      if (pubkey && !HEX64.test(pubkey)) return { status: 400, body: { error: "invalid pubkey" } };
      if (script && !P2TR_SCRIPT.test(script)) return { status: 400, body: { error: "invalid script" } };
      if (!pubkey && !script && !req.isAdmin) {
        return { status: 400, body: { error: "pubkey or script filter required" } };
      }
      const includeClosed = searchParams.get("include_closed") !== "0" && searchParams.get("include_closed") !== "false";
      const nowS = Math.floor(nowMs() / 1000);
      const rows = deps.rfqCtx().book.list().filter((row) => {
        if (row.status !== "filled" && !(includeClosed && row.status === "closed")) return false;
        const userPk = (row.side === 0 ? row.writerPubkey : row.holderPubkey).toLowerCase();
        const userSc = (row.side === 0 ? row.writerPkScript : row.holderPkScript).toLowerCase();
        if (pubkey && userPk !== pubkey) return false;
        if (script && userSc !== script) return false;
        return true;
      });
      const positions = await Promise.all(
        rows.map(async (row) => {
          const coin = row.status === "filled" && deps.getVaultCoin
            ? await deps.getVaultCoin(row, nowS).catch(() => null)
            : null;
          return positionView(row, coin);
        }),
      );
      return { status: 200, body: { positions } };
    }

    const posAction = /^\/v1\/positions\/([0-9a-f]{64})\/(reboard|settle|refund)$/.exec(pathname);
    if (method === "POST" && posAction) {
      const rfqId = posAction[1]!;
      const action = posAction[2]!;
      const row = deps.rfqCtx().book.get(rfqId);
      if (!row || (row.status !== "filled" && row.status !== "closed")) {
        return { status: 404, body: { error: "position not found" } };
      }
      if (row.status === "closed") {
        return { status: 409, body: { error: "position already closed", close_txid: row.closeTxid ?? null } };
      }
      const tMs = nowMs();
      const nowS = Math.floor(tMs / 1000);
      if (action === "reboard") {
        // M4: block public reboard griefing outside the renewal window (NIP-78 rfqIds are public).
        if (deps.getVaultCoin) {
          const coin = await deps.getVaultCoin(row, nowS).catch(() => null);
          if (!coin) return { status: 404, body: { error: "vault coin not found" } };
          const inside = coin.expiresAt !== null && coin.expiresAt - nowS <= renewalWindowS;
          if (!inside) {
            return {
              status: 409,
              body: {
                error: "outside_renewal_window",
                expires_at: coin.expiresAt,
                renewal_window_s: renewalWindowS,
              },
            };
          }
        }
        if (!takeCooldown(reboardCooldowns, rfqId, tMs, REBOARD_COOLDOWN_MS)) {
          return { status: 429, body: { error: "reboard cooldown active" } };
        }
        return deps.reboardPosition(row, nowS);
      }
      if (action === "settle") {
        if (!takeCooldown(settleCooldowns, rfqId, tMs, ACTION_COOLDOWN_MS)) {
          return { status: 429, body: { error: "settle cooldown active" } };
        }
        return deps.settlePosition(row, nowS);
      }
      if (!takeCooldown(refundCooldowns, rfqId, tMs, ACTION_COOLDOWN_MS)) {
        return { status: 429, body: { error: "refund cooldown active" } };
      }
      return deps.refundPosition(row, nowS);
    }

    if (method === "POST" && pathname === "/v1/close-rfq") {
      if (!deps.onCloseRfq) return { status: 501, body: { error: "early close not enabled" } };
      let raw: unknown;
      try {
        raw = await req.readBody(4096);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      return deps.onCloseRfq(raw, callerKey);
    }

    const closeExec = /^\/v1\/close-rfq\/([0-9a-f]{64})\/execute$/.exec(pathname);
    if (method === "POST" && closeExec) {
      if (!deps.onCloseExecute) return { status: 501, body: { error: "early close not enabled" } };
      let raw: unknown;
      try {
        raw = await req.readBody(4096);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      return deps.onCloseExecute(closeExec[1]!, raw, callerKey);
    }

    return { status: 404, body: { error: "not found" } };
  };
}
