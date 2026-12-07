import { generateSecretKey } from "nostr-tools/pure";

import {
  DUST_SATS,
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
  PAIR,
  QUOTE_TTL_S,
  SUPPORTED_OPTION_INTENT_PROGRAM_IDS,
  SUPPORTED_OPTION_VAULT_PROGRAM_IDS,
} from "../protocol/constants.ts";
import { bytesToHex, xOnly } from "../protocol/hex.ts";
import { kindAllowedInProgram } from "../protocol/kinds.ts";
import { premiumRefusal, type OptionPosition, type RfqQuote, type RfqRefusal, type RfqRequest } from "../protocol/messages.ts";
import { collectReplies, watchPositions } from "../protocol/nostr.ts";
import { bindContracts } from "../protocol/option-contracts.ts";
import { normalizeRefusalCode, refusalSentence } from "./explain.ts";
import { storedTerms, termsFrom, type SovereignSession } from "./session.ts";
import type { OptionTerms } from "./terms.ts";
import type { BuilderFeeConfig, FirmQuote, ResolvedSovereignConfig, SovereignRefusalCode, UserBinding } from "./types.ts";

export const DEFAULT_CLIENT_VAULT_PROGRAMS: readonly string[] = [
  OPTION_VAULT_V3_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
];

export const DEFAULT_CLIENT_INTENT_PROGRAMS: readonly string[] = [
  OPTION_INTENT_V1_PROGRAM_ID,
];

export type RfqQuoteTerms = Pick<OptionTerms, "side" | "kind" | "strike" | "limit" | "collateral" | "expiry">;

/**
 * Shared local verification & deterministic contract re-derivation for quotes received over
 * either Nostr NIP-44 or HTTP REST (`POST /api/v1/rfq`). Never trusts server-supplied addresses.
 */
export function verifyAndBindQuote(input: {
  quote: RfqQuote;
  expectedDeskPubkey: string;
  deskName: string;
  terms: RfqQuoteTerms;
  user: UserBinding;
  config: ResolvedSovereignConfig;
  now: number;
  builder?: BuilderFeeConfig;
  allowedVaultPrograms?: readonly string[];
}): FirmQuote | null {
  const { quote: q, terms, user, config, now } = input;
  const p = q.profile;
  if (q.solver_pubkey.toLowerCase() !== input.expectedDeskPubkey.toLowerCase()) return null;
  if (p.side !== terms.side || p.kind !== terms.kind || p.strike !== terms.strike || p.limit !== terms.limit || p.expiry !== terms.expiry) {
    return null;
  }

  const vaultProgramId = q.vault_program_id ?? OPTION_VAULT_PROGRAM_ID;
  const intentProgramId = q.intent_program_id ?? OPTION_INTENT_V1_PROGRAM_ID;
  const allowedVaults = input.allowedVaultPrograms ?? SUPPORTED_OPTION_VAULT_PROGRAM_IDS;
  if (!allowedVaults.includes(vaultProgramId) || !(SUPPORTED_OPTION_VAULT_PROGRAM_IDS as readonly string[]).includes(vaultProgramId)) {
    return null;
  }
  if (!(SUPPORTED_OPTION_INTENT_PROGRAM_IDS as readonly string[]).includes(intentProgramId)) return null;
  if (!kindAllowedInProgram(terms.kind, vaultProgramId)) return null;

  const collateral = BigInt(terms.side === 0 ? q.from_amount : q.to_amount);
  const intentPremium = BigInt(terms.side === 0 ? q.to_amount : q.from_amount);
  if (collateral !== terms.collateral) return null;

  // Validate builder fee consistency against OptionIntentV1 (`premium ∓ fee`).
  let vaultPremium = q.vault_premium ? BigInt(q.vault_premium) : intentPremium;
  let builderApplied: FirmQuote["builder"];
  if (input.builder) {
    if (!q.builder) return null;
    if (
      q.builder.fee_bps !== input.builder.feeBps ||
      q.builder.pk_script.toLowerCase() !== input.builder.pkScript.toLowerCase()
    ) {
      return null;
    }
    const feeSats = BigInt(q.builder.fee_sats);
    if (feeSats <= DUST_SATS) return null;
    const expectedFee = (vaultPremium * BigInt(input.builder.feeBps)) / 10_000n;
    if (feeSats !== expectedFee) return null;
    const expectedIntentPrem = terms.side === 0 ? vaultPremium - feeSats : vaultPremium + feeSats;
    if (intentPremium !== expectedIntentPrem) return null;
    builderApplied = {
      feeBps: q.builder.fee_bps,
      feeSats: feeSats.toString(),
      pkScript: q.builder.pk_script.toLowerCase(),
    };
  } else if (q.builder || (q.vault_premium && vaultPremium !== intentPremium)) {
    // Reject unsolicited builder fee injected by desk/MITM!
    return null;
  } else {
    vaultPremium = intentPremium;
  }

  if (premiumRefusal(vaultPremium, collateral, config.profile.qMax)) return null;
  if (premiumRefusal(intentPremium, collateral, config.profile.qMax)) return null;

  const deskIs = terms.side === 0 ? p.holder_pubkey : p.writer_pubkey;
  const userIs = terms.side === 0 ? p.writer_pubkey : p.holder_pubkey;
  if (deskIs !== input.expectedDeskPubkey || userIs !== user.pubkey) return null;
  if (q.valid_until <= now || q.valid_until > now + 2 * QUOTE_TTL_S) return null;
  if (p.deadline < now + 15 || p.deadline > now + 2 * QUOTE_TTL_S + 600) return null;
  if (p.deadline > terms.expiry - 30) return null;
  if (p.exit !== Number(config.profile.exit)) return null;
  if (p.void_after !== Number(config.profile.voidAfter)) return null;
  if (p.fallback_delay !== Number(config.profile.fallbackDelay)) return null;
  if (p.final_exit_delay !== Number(config.profile.finalExitDelay)) return null;
  if (!oracleKeyMatches(p.oracle_pubkey, config.oraclePubkey)) return null;
  if (!backupKeyMatches(p.backup_pubkey, input.expectedDeskPubkey, user.emulatorKey, config.backupPubkey, config.profile.isMainnet)) {
    return null;
  }

  let bound;
  try {
    bound = bindContracts(
      termsFrom(
        {
          side: terms.side,
          kind: terms.kind,
          strike: BigInt(terms.strike),
          limit: BigInt(terms.limit),
          collateral,
          premium: vaultPremium,
          ...(intentPremium !== vaultPremium ? { intentPremium } : {}),
          expiry: BigInt(terms.expiry),
          deadline: BigInt(p.deadline),
          deskPkHex: input.expectedDeskPubkey,
          oraclePkHex: p.oracle_pubkey,
          backupPkHex: p.backup_pubkey,
          voidAfter: BigInt(p.void_after),
          fallbackDelay: BigInt(p.fallback_delay),
          finalExitDelay: BigInt(p.final_exit_delay),
          exit: BigInt(p.exit),
          programId: vaultProgramId,
        },
        user,
        config.profile,
      ),
    );
  } catch {
    return null;
  }
  if (bound.intentAddress !== p.intent_address || bound.vaultAddress !== p.vault_address) return null;
  if (bytesToHex(bound.writerPkScript) !== p.writer_pk_script || bytesToHex(bound.holderPkScript) !== p.holder_pk_script) {
    return null;
  }
  if (bytesToHex(bound.userPkScript) !== user.pkScript) return null;

  return {
    rfqId: q.rfq_id,
    desk: input.deskName,
    deskPubkey: input.expectedDeskPubkey,
    validUntil: q.valid_until,
    side: terms.side,
    kind: terms.kind,
    strike: String(terms.strike),
    limit: String(terms.limit),
    collateral: collateral.toString(),
    premium: vaultPremium.toString(),
    ...(intentPremium !== vaultPremium ? { intentPremium: intentPremium.toString(), vaultPremium: vaultPremium.toString() } : {}),
    ...(builderApplied ? { builder: builderApplied } : {}),
    expiry: terms.expiry,
    deadline: p.deadline,
    exit: p.exit,
    voidAfter: p.void_after,
    fallbackDelay: p.fallback_delay,
    finalExitDelay: p.final_exit_delay,
    writerPubkey: p.writer_pubkey,
    writerPkScript: p.writer_pk_script,
    holderPubkey: p.holder_pubkey,
    holderPkScript: p.holder_pk_script,
    oraclePubkey: p.oracle_pubkey,
    backupPubkey: p.backup_pubkey,
    programId: vaultProgramId,
    intentProgramId,
    intentAddress: p.intent_address,
    vaultAddress: p.vault_address,
    userAddress: user.address,
    userPubkey: user.pubkey,
    userPkScript: user.pkScript,
    ...(user.bindingKind === "invalid" ? { keyUnverified: true } : {}),
    sendSats: (terms.side === 0 ? collateral : intentPremium).toString(),
  };
}

const HEX64 = /^[0-9a-f]{64}$/;

export function oracleKeyMatches(quoted: string, pinned: string | null): boolean {
  const candidate = quoted.trim().toLowerCase();
  const expected = pinned?.trim().toLowerCase() ?? "";
  return HEX64.test(candidate) && HEX64.test(expected) && candidate === expected;
}

/** The backup key is pinned, or on test networks the Arkade emulator's own key. Never the desk's. */
export function backupKeyMatches(
  quoted: string,
  deskPk: string,
  emulatorKey: Uint8Array,
  pinned: string | null,
  isMainnet: boolean,
): boolean {
  const candidate = quoted.trim().toLowerCase();
  if (!HEX64.test(candidate) || candidate === deskPk.trim().toLowerCase()) return false;
  if (isMainnet && !pinned) return false;
  return candidate === (pinned || bytesToHex(xOnly(emulatorKey)));
}

/** Mainnet requires a pinned backup key distinct from desk and oracle in addition to desk + oracle. */
export function isRfqReady(config: Pick<ResolvedSovereignConfig, "profile" | "desks" | "oraclePubkey" | "backupPubkey">): boolean {
  if (config.desks.length === 0 || config.oraclePubkey === null) return false;
  if (config.profile.isMainnet && config.backupPubkey === null) return false;
  return true;
}

function randomId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function isQuote(value: unknown): value is RfqQuote {
  return Boolean(value && typeof value === "object" && (value as { type?: string }).type === "rfq_quote");
}

function isRefusal(value: unknown): value is RfqRefusal {
  return Boolean(value && typeof value === "object" && (value as { type?: string }).type === "rfq_refusal");
}

export type QuoteResult = {
  quotes: FirmQuote[];
  refusalCodes: SovereignRefusalCode[];
  note: string;
};

export function createRfq(session: SovereignSession) {
  const { config } = session;
  const activeSubs = new Set<{ close(): void }>();

  async function announcementBinds(a: OptionPosition): Promise<boolean> {
    try {
      const { serverKey, emulatorKey } = await session.sessionKeys();
      const deskIs = a.side === 0 ? a.holder_pubkey : a.writer_pubkey;
      if (!backupKeyMatches(a.backup_pubkey, deskIs, emulatorKey, config.backupPubkey, config.profile.isMainnet)) return false;
      const bound = bindContracts(
        storedTerms(
          {
            side: a.side,
            kind: a.kind,
            strike: a.strike,
            limit: a.limit,
            collateral: a.collateral,
            premium: a.premium,
            expiry: a.expiry,
            deadline: 0,
            exit: a.exit,
            voidAfter: a.void_after,
            fallbackDelay: a.fallback_delay,
            finalExitDelay: a.final_exit_delay,
            writerPubkey: a.writer_pubkey,
            writerPkScript: a.writer_pk_script,
            holderPubkey: a.holder_pubkey,
            holderPkScript: a.holder_pk_script,
            oraclePubkey: a.oracle_pubkey,
            backupPubkey: a.backup_pubkey,
            programId: a.program_id,
          },
          serverKey,
          emulatorKey,
          config.profile.hrp,
        ),
      );
      return (
        bound.vaultAddress === a.vault_address &&
        bytesToHex(bound.writerPkScript) === a.writer_pk_script &&
        bytesToHex(bound.holderPkScript) === a.holder_pk_script
      );
    } catch {
      return false;
    }
  }

  return {
    rfqReady(): boolean {
      return isRfqReady(config);
    },

    async requestQuotes(input: {
      terms: RfqQuoteTerms;
      userAddress: string;
      userPubkey?: string;
      builder?: BuilderFeeConfig;
      supportedVaultPrograms?: readonly string[];
    }): Promise<QuoteResult> {
      const { terms } = input;
      const names = new Map(config.desks.map((desk) => [desk.pubkey, desk.name]));
      const user = await session.userBinding(input.userAddress, input.userPubkey);
      const supportedVault = input.supportedVaultPrograms?.length
        ? [...input.supportedVaultPrograms]
        : [...DEFAULT_CLIENT_VAULT_PROGRAMS];
      const request: RfqRequest = {
        v: 1,
        type: "rfq_request",
        rfq_id: randomId(),
        pair: PAIR,
        amount_side: terms.side === 0 ? "from" : "to",
        amount: terms.collateral.toString(),
        supported_vault_programs: supportedVault,
        supported_intent_programs: [...DEFAULT_CLIENT_INTENT_PROGRAMS],
        ...(input.builder
          ? {
              builder: {
                fee_bps: input.builder.feeBps,
                pk_script: input.builder.pkScript.trim().toLowerCase(),
              },
            }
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
      const secret = generateSecretKey();
      const ask = () => {
        const answered = new Set<string>();
        return collectReplies({
          relays: config.relays,
          secretKey: secret,
          recipients: config.desks.map((desk) => desk.pubkey),
          payload: request,
          timeoutMs: 8_000,
          accept: (incoming) => names.has(incoming.from) && (incoming.message as { rfq_id?: string }).rfq_id === request.rfq_id,
          done: (incoming) => {
            answered.add(incoming.from);
            return answered.size >= names.size;
          },
        });
      };
      let replies = await ask();
      if (replies.length === 0) replies = await ask();
      const now = Math.floor(Date.now() / 1000);
      const quotes: FirmQuote[] = [];
      const reasons: string[] = [];
      for (const incoming of replies) {
        if (!names.has(incoming.from)) continue;
        if (isRefusal(incoming.message)) {
          reasons.push(incoming.message.reason);
          continue;
        }
        if (!isQuote(incoming.message)) continue;
        const verified = verifyAndBindQuote({
          quote: incoming.message,
          expectedDeskPubkey: incoming.from,
          deskName: names.get(incoming.from) ?? incoming.from.slice(0, 8),
          terms,
          user,
          config,
          now,
          builder: input.builder,
          allowedVaultPrograms: supportedVault,
        });
        if (verified) quotes.push(verified);
      }
      if (quotes.length === 0) {
        const refusalCodes: SovereignRefusalCode[] = reasons.length
          ? reasons.map(normalizeRefusalCode)
          : ["no_answer"];
        return {
          quotes,
          refusalCodes,
          note: reasons[0] ? refusalSentence(reasons[0]) : refusalSentence("no_answer"),
        };
      }
      quotes.sort((a, b) => {
        const pa = BigInt(a.premium);
        const pb = BigInt(b.premium);
        const better = terms.side === 0 ? pa > pb : pa < pb;
        return pa === pb ? 0 : better ? -1 : 1;
      });
      return { quotes, refusalCodes: [], note: "" };
    },

    watchMyPositions(
      userPkScript: string,
      onPosition: (position: OptionPosition) => void,
      userPubkey?: string,
    ): { close(): void } {
      const mine = userPkScript.toLowerCase();
      const minePubkey = userPubkey?.trim().toLowerCase() ?? "";
      const matchByPubkey = HEX64.test(minePubkey) && minePubkey !== mine.slice(4);
      const desks = new Set(config.desks.map((desk) => desk.pubkey));
      if (desks.size === 0) return { close() {} };
      let closed = false;
      const sub = watchPositions({
        relays: config.relays,
        authors: [...desks],
        onPosition: (position, signerPubkey) => {
          if (!desks.has(signerPubkey.toLowerCase())) return;
          const deskIs = position.side === 0 ? position.holder_pubkey : position.writer_pubkey;
          const userScript = position.side === 0 ? position.writer_pk_script : position.holder_pk_script;
          const userPk = position.side === 0 ? position.writer_pubkey : position.holder_pubkey;
          const sameScript = userScript === mine;
          const sameKey = matchByPubkey && userPk === minePubkey && userPk !== userScript.slice(4);
          if (!desks.has(deskIs) || (!sameScript && !sameKey)) return;
          if (!(SUPPORTED_OPTION_VAULT_PROGRAM_IDS as readonly string[]).includes(position.program_id)) return;
          if (!oracleKeyMatches(position.oracle_pubkey, config.oraclePubkey)) return;
          void announcementBinds(position).then((ok) => {
            if (ok && !closed) onPosition(position);
          });
        },
      });
      const handle = {
        close() {
          closed = true;
          activeSubs.delete(handle);
          sub.close();
        },
      };
      activeSubs.add(handle);
      return handle;
    },

    dispose() {
      for (const sub of [...activeSubs]) sub.close();
      activeSubs.clear();
    },
  };
}
