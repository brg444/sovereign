import type { OptionChainSnapshot } from "../protocol/chain.ts";
import { PAIR } from "../protocol/constants.ts";
import { bytesToHex } from "../protocol/hex.ts";
import {
  parseWire,
  type BatchRfqRequest,
  type CloseQuote,
  type CloseRefusal,
  type CloseRequest,
  type CloseSettled,
  type CloseSubmit,
  type RfqRequest,
} from "../protocol/messages.ts";
import { verifyAndBindBatchQuote } from "./batch.ts";
import { normalizeRefusalCode, refusalSentence } from "./explain.ts";
import {
  DEFAULT_CLIENT_INTENT_PROGRAMS,
  DEFAULT_CLIENT_VAULT_PROGRAMS,
  verifyAndBindQuote,
  type QuoteResult,
  type RfqQuoteTerms,
} from "./rfq.ts";
import type {
  ApiPositionRow,
  BatchQuoteResult,
  BuilderFeeConfig,
  DeskPublicInfo,
  ResolvedSovereignConfig,
  UserBinding,
} from "./types.ts";

function randomHex32(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export type SovereignRestClient = {
  readonly baseUrl: string;
  getInfo(signal?: AbortSignal): Promise<DeskPublicInfo>;
  getChain(expiry?: number, signal?: AbortSignal): Promise<OptionChainSnapshot>;
  getOraclePrices(params?: { from?: number; to?: number; limit?: number }, signal?: AbortSignal): Promise<unknown>;
  getOracleFixing(expiry: number, signal?: AbortSignal): Promise<unknown>;
  requestQuote(input: {
    terms: RfqQuoteTerms;
    user: UserBinding;
    config: ResolvedSovereignConfig;
    builder?: BuilderFeeConfig;
    supportedVaultPrograms?: readonly string[];
    signal?: AbortSignal;
  }): Promise<QuoteResult>;
  getRfqStatus(rfqId: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  requestBatchQuote(input: {
    legs: readonly RfqQuoteTerms[];
    user: UserBinding;
    config: ResolvedSovereignConfig;
    builder?: BuilderFeeConfig;
    supportedVaultPrograms?: readonly string[];
    referenceSpotCents: number;
    referenceVols: readonly number[];
    referenceSpreadBps?: number;
    referenceBasisBps?: number;
    maxLegPremiumDeviation?: number;
    signal?: AbortSignal;
  }): Promise<BatchQuoteResult & { boundBatch?: import("../protocol/batch.ts").BoundBatchIntent }>;
  getBatchStatus(batchId: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  getPositions(filter: { pubkey?: string; script?: string; includeClosed?: boolean }, signal?: AbortSignal): Promise<ApiPositionRow[]>;
  reboardPosition(rfqId: string, signal?: AbortSignal): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }>;
  settlePosition(rfqId: string, signal?: AbortSignal): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }>;
  refundPosition(rfqId: string, signal?: AbortSignal): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }>;
  requestCloseQuote(req: CloseRequest, signal?: AbortSignal): Promise<CloseQuote | CloseRefusal>;
  executeCloseSubmit(sub: CloseSubmit, signal?: AbortSignal): Promise<CloseSettled | CloseRefusal>;
};

/**
 * Pure `fetch` REST client for `/api/v1/*`.
 * Every single-leg and multi-leg firm quote is **still locally re-derived** against pinned
 * desk/oracle/backup/server/emulator keys before returning to callers.
 */
export function createRestClient(
  apiBaseUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): SovereignRestClient {
  const baseUrl = apiBaseUrl.trim().replace(/\/+$/, "");

  async function jsonReq(path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: unknown }> {
    const res = await fetchImpl(`${baseUrl}${path}`, init);
    const text = await res.text();
    let body: unknown = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { error: text || `http ${res.status}` };
    }
    return { ok: res.ok, status: res.status, body };
  }

  return {
    baseUrl,

    async getInfo(signal) {
      const res = await jsonReq("/api/v1/info", { signal });
      if (!res.ok) throw new Error(`info failed (${res.status})`);
      return res.body as DeskPublicInfo;
    },

    async getChain(expiry, signal) {
      const q = expiry !== undefined ? `?expiry=${Math.floor(expiry)}` : "";
      const res = await jsonReq(`/api/v1/chain${q}`, { signal });
      if (!res.ok) throw new Error(`chain failed (${res.status})`);
      return res.body as OptionChainSnapshot;
    },

    async getOraclePrices(params, signal) {
      const sp = new URLSearchParams();
      if (params?.from !== undefined) sp.set("from", String(Math.floor(params.from)));
      if (params?.to !== undefined) sp.set("to", String(Math.floor(params.to)));
      if (params?.limit !== undefined) sp.set("limit", String(Math.floor(params.limit)));
      const qs = sp.toString() ? `?${sp}` : "";
      const res = await jsonReq(`/api/v1/oracle/prices${qs}`, { signal });
      if (!res.ok) throw new Error(`oracle prices failed (${res.status})`);
      return res.body;
    },

    async getOracleFixing(expiry, signal) {
      const res = await jsonReq(`/api/v1/oracle/fixing?expiry=${Math.floor(expiry)}`, { signal });
      if (!res.ok) throw new Error(`oracle fixing failed (${res.status})`);
      return res.body;
    },

    async requestQuote(input) {
      const { terms, user, config } = input;
      const desk = config.desks[0];
      if (!desk) {
        return { quotes: [], refusalCodes: ["no_answer"], note: refusalSentence("no_answer") };
      }
      const supportedVault = input.supportedVaultPrograms?.length
        ? [...input.supportedVaultPrograms]
        : [...DEFAULT_CLIENT_VAULT_PROGRAMS];
      const payload: RfqRequest = {
        v: 1,
        type: "rfq_request",
        rfq_id: randomHex32(),
        pair: PAIR,
        amount_side: terms.side === 0 ? "from" : "to",
        amount: terms.collateral.toString(),
        supported_vault_programs: supportedVault,
        supported_intent_programs: [...DEFAULT_CLIENT_INTENT_PROGRAMS],
        ...(input.builder
          ? { builder: { fee_bps: input.builder.feeBps, pk_script: input.builder.pkScript.trim().toLowerCase() } }
          : {}),
        profile: {
          side: terms.side,
          kind: terms.kind,
          strike: terms.strike,
          limit: terms.limit,
          expiry: terms.expiry,
          user_pubkey: user.pubkey,
          user_pk_script: user.pkScript,
        },
      };
      const res = await jsonReq("/api/v1/rfq", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: input.signal ?? AbortSignal.timeout(10_000),
      });
      const parsed = parseWire(res.body);
      if (parsed?.type === "rfq_refusal") {
        return {
          quotes: [],
          refusalCodes: [normalizeRefusalCode(parsed.reason)],
          note: refusalSentence(parsed.reason),
        };
      }
      if (!res.ok || parsed?.type !== "rfq_quote") {
        const rawErr = (res.body as { error?: string } | null)?.error ?? `http_${res.status}`;
        return {
          quotes: [],
          refusalCodes: [normalizeRefusalCode(rawErr)],
          note: refusalSentence(rawErr),
        };
      }
      const deskMatch = config.desks.find((d) => d.pubkey.toLowerCase() === parsed.solver_pubkey.toLowerCase());
      if (!deskMatch) {
        return { quotes: [], refusalCodes: ["desk_script"], note: refusalSentence("desk script") };
      }
      const verified = verifyAndBindQuote({
        quote: parsed,
        expectedDeskPubkey: deskMatch.pubkey,
        deskName: deskMatch.name,
        terms,
        user,
        config,
        now: Math.floor(Date.now() / 1000),
        builder: input.builder,
        allowedVaultPrograms: supportedVault,
      });
      if (!verified) {
        return { quotes: [], refusalCodes: ["invalid_request"], note: "Quote failed local contract verification." };
      }
      return { quotes: [verified], refusalCodes: [], note: "" };
    },

    async getRfqStatus(rfqId, signal) {
      const res = await jsonReq(`/api/v1/rfq/${rfqId.toLowerCase()}`, { signal });
      if (!res.ok) throw new Error(`rfq status failed (${res.status})`);
      return res.body as Record<string, unknown>;
    },

    async requestBatchQuote(input) {
      const { legs, user, config } = input;
      if (legs.length < 2 || legs.length > 4) {
        return { quote: null, refusalCodes: ["invalid_request"], note: "A batch requires 2 to 4 legs." };
      }
      const supportedVault = input.supportedVaultPrograms?.length
        ? [...input.supportedVaultPrograms]
        : [...DEFAULT_CLIENT_VAULT_PROGRAMS];
      const legIds = legs.map(() => randomHex32());
      const payload: BatchRfqRequest = {
        v: 1,
        type: "batch_rfq_request",
        batch_id: randomHex32(),
        pair: PAIR,
        user_pubkey: user.pubkey,
        user_pk_script: user.pkScript,
        supported_vault_programs: supportedVault,
        ...(input.builder
          ? { builder: { fee_bps: input.builder.feeBps, pk_script: input.builder.pkScript.trim().toLowerCase() } }
          : {}),
        legs: legs.map((l, i) => ({
          rfq_id: legIds[i]!,
          side: l.side,
          kind: l.kind,
          strike: l.strike,
          limit: l.limit,
          expiry: l.expiry,
          amount: l.collateral.toString(),
        })),
      };
      const res = await jsonReq("/api/v1/rfq/batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: input.signal ?? AbortSignal.timeout(12_000),
      });
      const parsed = parseWire(res.body);
      if (parsed?.type === "batch_rfq_refusal") {
        return {
          quote: null,
          refusalCodes: [normalizeRefusalCode(parsed.reason)],
          note: refusalSentence(parsed.reason),
        };
      }
      if (!res.ok || parsed?.type !== "batch_rfq_quote") {
        const rawErr = (res.body as { error?: string } | null)?.error ?? `http_${res.status}`;
        return {
          quote: null,
          refusalCodes: [normalizeRefusalCode(rawErr)],
          note: refusalSentence(rawErr),
        };
      }
      const deskMatch = config.desks.find((d) => d.pubkey.toLowerCase() === parsed.solver_pubkey.toLowerCase());
      if (!deskMatch) {
        return { quote: null, refusalCodes: ["desk_script"], note: refusalSentence("desk script") };
      }
      const verified = verifyAndBindBatchQuote({
        quote: parsed,
        expectedDeskPubkey: deskMatch.pubkey,
        deskName: deskMatch.name,
        requestedLegs: legs,
        requestedLegIds: legIds,
        user,
        config,
        now: Math.floor(Date.now() / 1000),
        builder: input.builder,
        allowedVaultPrograms: supportedVault,
        referenceSpotCents: input.referenceSpotCents,
        referenceVols: input.referenceVols,
        referenceSpreadBps: input.referenceSpreadBps,
        referenceBasisBps: input.referenceBasisBps,
        maxLegPremiumDeviation: input.maxLegPremiumDeviation,
      });
      if (!verified) {
        return { quote: null, refusalCodes: ["invalid_request"], note: "Batch quote failed local contract or per-leg verification." };
      }
      return { quote: verified.firm, boundBatch: verified.boundBatch, refusalCodes: [], note: "" };
    },

    async getBatchStatus(batchId, signal) {
      const res = await jsonReq(`/api/v1/rfq/batch/${batchId.toLowerCase()}`, { signal });
      if (!res.ok) throw new Error(`batch status failed (${res.status})`);
      return res.body as Record<string, unknown>;
    },

    async getPositions(filter, signal) {
      const sp = new URLSearchParams();
      if (filter.pubkey) sp.set("pubkey", filter.pubkey.toLowerCase());
      if (filter.script) sp.set("script", filter.script.toLowerCase());
      if (filter.includeClosed === false) sp.set("include_closed", "0");
      const res = await jsonReq(`/api/v1/positions?${sp}`, { signal });
      if (!res.ok) throw new Error(`positions failed (${res.status})`);
      return ((res.body as { positions?: ApiPositionRow[] }).positions ?? []);
    },

    async reboardPosition(rfqId, signal) {
      const res = await jsonReq(`/api/v1/positions/${rfqId.toLowerCase()}/reboard`, { method: "POST", signal });
      return { ok: res.ok, status: res.status, body: (res.body ?? {}) as Record<string, unknown> };
    },

    async settlePosition(rfqId, signal) {
      const res = await jsonReq(`/api/v1/positions/${rfqId.toLowerCase()}/settle`, { method: "POST", signal });
      return { ok: res.ok, status: res.status, body: (res.body ?? {}) as Record<string, unknown> };
    },

    async refundPosition(rfqId, signal) {
      const res = await jsonReq(`/api/v1/positions/${rfqId.toLowerCase()}/refund`, { method: "POST", signal });
      return { ok: res.ok, status: res.status, body: (res.body ?? {}) as Record<string, unknown> };
    },

    async requestCloseQuote(req, signal) {
      const res = await jsonReq("/api/v1/close-rfq", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
        signal: signal ?? AbortSignal.timeout(10_000),
      });
      const parsed = parseWire(res.body);
      if (parsed?.type === "close_quote" || parsed?.type === "close_refusal") return parsed;
      return {
        v: 1,
        type: "close_refusal",
        close_id: req.close_id,
        rfq_id: req.rfq_id,
        reason: (res.body as { error?: string } | null)?.error ?? `http_${res.status}`,
      };
    },

    async executeCloseSubmit(sub, signal) {
      const res = await jsonReq(`/api/v1/close-rfq/${sub.close_id.toLowerCase()}/execute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(sub),
        signal: signal ?? AbortSignal.timeout(20_000),
      });
      const parsed = parseWire(res.body);
      if (parsed?.type === "close_settled" || parsed?.type === "close_refusal") return parsed;
      return {
        v: 1,
        type: "close_refusal",
        close_id: sub.close_id,
        rfq_id: sub.rfq_id,
        reason: (res.body as { error?: string } | null)?.error ?? `http_${res.status}`,
      };
    },
  };
}
