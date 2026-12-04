import { generateSecretKey } from "nostr-tools/pure";

import {
  OPTION_VAULT_PROGRAM_ID,
  PAIR,
  QUOTE_TTL_S,
  SUPPORTED_OPTION_VAULT_PROGRAM_IDS,
} from "../../protocol/constants.ts";
import { bindContracts } from "../../protocol/contracts.ts";
import { bytesToHex, xOnly } from "../../protocol/hex.ts";
import { premiumRefusal, type RfqQuote, type RfqRefusal, type RfqRequest } from "../../protocol/messages.ts";
import { collectReplies, watchPositions } from "../../protocol/nostr.ts";
import type { OptionPosition } from "../../protocol/messages.ts";
import { CONFIG } from "./config.ts";
import { ACTIVE_PROFILE, clientLocks, sessionKeys, storedTerms, termsFrom, userBinding, type StoredTerms } from "./fund.ts";
import type { OptionTerms } from "./terms.ts";

const HEX64 = /^[0-9a-f]{64}$/;

export function oracleKeyMatches(quoted: string, pinned: string | null = CONFIG.oraclePubkey): boolean {
  const candidate = quoted.trim().toLowerCase();
  const expected = pinned?.trim().toLowerCase() ?? "";
  return HEX64.test(candidate) && HEX64.test(expected) && candidate === expected;
}

/** The backup key is pinned, or on test networks the Arkade emulator's own key. Never the desk's. */
export function backupKeyMatches(quoted: string, deskPk: string, emulatorKey: Uint8Array, pinned: string | null = CONFIG.backupPubkey): boolean {
  const candidate = quoted.trim().toLowerCase();
  if (!HEX64.test(candidate) || candidate === deskPk.trim().toLowerCase()) return false;
  if (ACTIVE_PROFILE.isMainnet && !pinned) return false;
  return candidate === (pinned || bytesToHex(xOnly(emulatorKey)));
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

/** A firm quote that passed every check, ready to fund. */
export type FirmQuote = StoredTerms & {
  rfqId: string;
  desk: string;
  deskPubkey: string;
  validUntil: number;
  intentAddress: string;
  vaultAddress: string;
  userAddress: string;
  userPubkey: string;
  userPkScript: string;
  /** Sats the client sends to the intent address. */
  sendSats: string;
};

const REFUSALS: Record<string, string> = {
  collateral: "the amount is outside what it quotes",
  expiry: "it does not quote that date",
  kind: "it does not quote this product today",
  side: "it does not quote this side today",
  limit: "the Protection Limit is outside what it quotes",
  premium: "the price came out too small to quote",
  unquotable: "it could not price these terms",
  "spot unavailable": "its Bitcoin price feed is down",
  "deribit unavailable": "its volatility feed is down",
  oracle: "its oracle is unavailable",
  "oracle mismatch": "its oracle key changed",
  draining: "it is not taking new positions",
  "rate limit": "too many requests came from this page",
  "float short": "it has no Bitcoin free to lock for these terms right now",
  exposure: "it is at its limit for this strike",
  "user script": "your wallet address did not match its derivation",
  "desk script": "its own address did not match",
  "backup key": "its backup key is misconfigured",
  register: "it could not register the contract",
  expired: "the request lapsed before it could quote",
  "too many open quotes": "this wallet has too many prices open; let one lapse first",
  "desk busy": "it is busy; try again in a moment",
  "oracle stale": "the oracle’s price is out of date",
  "price basis": "the oracle and the exchanges disagree on the price",
  "rfq_id used": "that quote request was already used; ask again for a fresh price",
  "invalid request": "those quote terms are not valid",
};

export function refusalSentence(reason: string): string {
  const said = REFUSALS[reason] ?? reason;
  return `The desk declined: ${said}.`;
}

/**
 * Ask every pinned desk for a firm price over NIP-44, then keep only quotes
 * whose contracts this page derives to the same addresses from its own copy
 * of the terms. The best price for the client comes first.
 */
export async function requestQuotes(input: {
  terms: OptionTerms;
  userAddress: string;
  userPubkey?: string;
}): Promise<{ quotes: FirmQuote[]; note: string }> {
  const { terms } = input;
  const names = new Map(CONFIG.desks.map((desk) => [desk.pubkey, desk.name]));
  const user = await userBinding(input.userAddress, input.userPubkey);
  const request: RfqRequest = {
    v: 1,
    type: "rfq_request",
    rfq_id: randomId(),
    pair: PAIR,
    amount_side: terms.side === 0 ? "from" : "to",
    amount: terms.collateral.toString(),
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
  // Wait for every pinned desk to answer (or the timeout), so a fast bad quote
  // neither ends the request nor hides a better one.
  const ask = () => {
    const answered = new Set<string>();
    return collectReplies({
      relays: CONFIG.relays,
      secretKey: secret,
      recipients: CONFIG.desks.map((desk) => desk.pubkey),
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
    const q = incoming.message;
    const p = q.profile;
    if (q.solver_pubkey !== incoming.from) continue;
    if (p.side !== terms.side || p.kind !== terms.kind || p.strike !== terms.strike || p.limit !== terms.limit || p.expiry !== terms.expiry) continue;
    const collateral = BigInt(terms.side === 0 ? q.from_amount : q.to_amount);
    const premium = BigInt(terms.side === 0 ? q.to_amount : q.from_amount);
    if (collateral !== terms.collateral) continue;
    if (premiumRefusal(premium, collateral, ACTIVE_PROFILE.qMax)) continue;
    const deskIs = terms.side === 0 ? p.holder_pubkey : p.writer_pubkey;
    const userIs = terms.side === 0 ? p.writer_pubkey : p.holder_pubkey;
    if (deskIs !== incoming.from || userIs !== user.pubkey) continue;
    // The deposit can only be taken back after the deadline, so a deadline beyond
    // the price's own life would hand the desk a free option on the client's coins.
    if (q.valid_until <= now || q.valid_until > now + 2 * QUOTE_TTL_S) continue;
    if (p.deadline < now + 15 || p.deadline > now + 2 * QUOTE_TTL_S || p.deadline > q.valid_until + 30) continue;
    if (p.deadline > terms.expiry - 30) continue;
    if (p.exit !== Number(ACTIVE_PROFILE.exit)) continue;
    if (p.void_after !== Number(ACTIVE_PROFILE.voidAfter)) continue;
    if (p.fallback_delay !== Number(ACTIVE_PROFILE.fallbackDelay)) continue;
    if (p.final_exit_delay !== Number(ACTIVE_PROFILE.finalExitDelay)) continue;
    if (!oracleKeyMatches(p.oracle_pubkey)) continue;
    if (!backupKeyMatches(p.backup_pubkey, incoming.from, user.emulatorKey)) continue;
    let bound;
    try {
      bound = bindContracts(termsFrom({
        side: terms.side,
        kind: terms.kind,
        strike: BigInt(terms.strike),
        limit: BigInt(terms.limit),
        collateral,
        premium,
        expiry: BigInt(terms.expiry),
        deadline: BigInt(p.deadline),
        deskPkHex: incoming.from,
        oraclePkHex: p.oracle_pubkey,
        backupPkHex: p.backup_pubkey,
        voidAfter: BigInt(p.void_after),
        fallbackDelay: BigInt(p.fallback_delay),
        finalExitDelay: BigInt(p.final_exit_delay),
        exit: BigInt(p.exit),
      }, user));
    } catch {
      continue;
    }
    if (bound.intentAddress !== p.intent_address || bound.vaultAddress !== p.vault_address) continue;
    if (bytesToHex(bound.writerPkScript) !== p.writer_pk_script || bytesToHex(bound.holderPkScript) !== p.holder_pk_script) continue;
    if (bytesToHex(bound.userPkScript) !== user.pkScript) continue;
    quotes.push({
      rfqId: q.rfq_id,
      desk: names.get(incoming.from) ?? incoming.from.slice(0, 8),
      deskPubkey: incoming.from,
      validUntil: q.valid_until,
      side: terms.side,
      kind: terms.kind,
      strike: String(terms.strike),
      limit: String(terms.limit),
      collateral: collateral.toString(),
      premium: premium.toString(),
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
      programId: OPTION_VAULT_PROGRAM_ID,
      intentAddress: p.intent_address,
      vaultAddress: p.vault_address,
      userAddress: user.address,
      userPubkey: user.pubkey,
      userPkScript: user.pkScript,
      sendSats: clientLocks({ side: terms.side, collateral, premium }).toString(),
    });
  }
  if (quotes.length === 0) {
    return { quotes, note: reasons[0] ? refusalSentence(reasons[0]) : "The desk did not answer. Try again in a moment." };
  }
  // Earn wants the highest premium paid to it; Protect the lowest premium it pays.
  quotes.sort((a, b) => {
    const pa = BigInt(a.premium);
    const pb = BigInt(b.premium);
    const better = terms.side === 0 ? pa > pb : pa < pb;
    return pa === pb ? 0 : better ? -1 : 1;
  });
  return { quotes, note: "" };
}

/**
 * Filled vaults the pinned desks announced in the clear (NIP-78) that name this
 * wallet's script. Positions come back on any browser once the wallet connects.
 */
export function watchMyPositions(userPkScript: string, onPosition: (position: OptionPosition) => void): { close(): void } {
  const mine = userPkScript.toLowerCase();
  const desks = new Set(CONFIG.desks.map((desk) => desk.pubkey));
  let closed = false;
  const sub = watchPositions({
    relays: CONFIG.relays,
    onPosition: (position) => {
      const deskIs = position.side === 0 ? position.holder_pubkey : position.writer_pubkey;
      const userScript = position.side === 0 ? position.writer_pk_script : position.holder_pk_script;
      if (!desks.has(deskIs) || userScript !== mine) return;
      if (!(SUPPORTED_OPTION_VAULT_PROGRAM_IDS as readonly string[]).includes(position.program_id)) return;
      if (!oracleKeyMatches(position.oracle_pubkey)) return;
      void announcementBinds(position).then((ok) => {
        if (ok && !closed) onPosition(position);
      });
    },
  });
  return {
    close() {
      closed = true;
      sub.close();
    },
  };
}

/**
 * An announcement is signed by either party, so anyone can publish one naming
 * a pinned desk. It counts only when its own terms rebuild to the vault address
 * and scripts it claims, with a pinned backup key; the watcher then also needs
 * a coin of at least the collateral at that vault.
 */
async function announcementBinds(a: OptionPosition): Promise<boolean> {
  try {
    const { serverKey, emulatorKey } = await sessionKeys();
    const deskIs = a.side === 0 ? a.holder_pubkey : a.writer_pubkey;
    if (!backupKeyMatches(a.backup_pubkey, deskIs, emulatorKey)) return false;
    const bound = bindContracts(storedTerms({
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
    }, serverKey, emulatorKey));
    return bound.vaultAddress === a.vault_address
      && bytesToHex(bound.writerPkScript) === a.writer_pk_script
      && bytesToHex(bound.holderPkScript) === a.holder_pk_script;
  } catch {
    return false;
  }
}
