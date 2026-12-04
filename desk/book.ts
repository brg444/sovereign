import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import type { OptionKind, OptionSide } from "../protocol/constants.ts";
import { writeJsonFile } from "../protocol/sqlite-storage.ts";

export type QuoteStatus = "open" | "filled" | "expired";

/**
 * One bilateral Sovereign option quote:
 * - side 0 (Earn / Covered Call writer): client locks `collateral`; desk pays `premium` upfront.
 * - side 1 (Protect / option buyer):     client locks `premium`; desk locks `collateral` in `OptionVault`.
 */
export type QuoteRow = {
  rfqId: string;
  side: OptionSide;
  kind: OptionKind;
  collateral: string;
  premium: string;
  strike: string;
  limit: string;
  expiry: number;
  deadline: number;
  validUntil: number;
  exit: number;
  writerPubkey: string;
  writerPkScript: string;
  holderPubkey: string;
  holderPkScript: string;
  oraclePubkey: string;
  backupPubkey: string;
  voidAfter: number;
  fallbackDelay: number;
  finalExitDelay: number;
  programId?: string;
  intentAddress: string;
  vaultAddress: string;
  status: QuoteStatus;
  fillTxid?: string;
  createdAt: number;
  clientPubkey: string;
};

export type Caps = {
  perStrike: bigint;
  total: bigint;
};

type FileShape = {
  quotes: QuoteRow[];
  usedIds?: string[];
};

export const MAX_USED_RFQ_IDS = 50_000;

/** Legacy book rows missing valid `side`, `kind`, or a 64-hex `oraclePubkey` cannot be registered or filled. */
export function hasOracle(row: Partial<QuoteRow>): boolean {
  const validKind = row.kind === 0 || row.kind === 1 || row.kind === 2 || row.kind === 3 || row.kind === 4;
  const validSide = row.side === 0 || row.side === 1;
  return validKind && validSide && /^[0-9a-f]{64}$/.test(row.oraclePubkey ?? "");
}

/**
 * Desk Arkade float required to fill a quote:
 * - side 0 (client writes / desk buys option): desk pays `premium`.
 * - side 1 (client buys / desk writes option): desk locks `collateral`.
 */
export function outlay(row: Pick<QuoteRow, "side" | "collateral" | "premium">): bigint {
  return row.side === 0 ? BigInt(row.premium) : BigInt(row.collateral);
}

/** Float already promised by open unexpired quotes. A new quote has to fit beside this. */
export function openOutlay(rows: readonly QuoteRow[], now: number): bigint {
  let sum = 0n;
  for (const row of rows) {
    if (row.status === "open" && row.deadline > now) sum += outlay(row);
  }
  return sum;
}

function liveQuote(row: QuoteRow, now: number): boolean {
  if (row.status === "open") return row.deadline > now;
  if (row.status === "filled") {
    if (!row.fillTxid) return true;
    return row.expiry > now;
  }
  return false;
}

export type QuoteFilter = "live" | "open" | "filled" | "expired" | "all";

/** Expired rows and fills whose vault has already expired. The book does not need them. */
export function finishedQuote(row: QuoteRow, now: number): boolean {
  if (row.status === "expired") return true;
  return row.status === "filled" && Boolean(row.fillTxid) && row.expiry <= now;
}

export function quoteCounts(rows: readonly QuoteRow[], now: number): {
  live: number;
  open: number;
  filled: number;
  expired: number;
  total: number;
} {
  const counts = { live: 0, open: 0, filled: 0, expired: 0, total: rows.length };
  for (const row of rows) {
    if (row.status === "open") counts.open += 1;
    else if (row.status === "filled") counts.filled += 1;
    else counts.expired += 1;
    if (liveQuote(row, now)) counts.live += 1;
  }
  return counts;
}

export function pageQuotes(rows: readonly QuoteRow[], opts: {
  filter: QuoteFilter;
  now: number;
  offset: number;
  limit: number;
}): { quotes: QuoteRow[]; total: number; offset: number; limit: number } {
  const matched: QuoteRow[] = [];
  for (const row of rows) {
    if (opts.filter === "all" || (opts.filter === "live" ? liveQuote(row, opts.now) : row.status === opts.filter)) {
      matched.push(row);
    }
  }
  matched.sort((a, b) => b.createdAt - a.createdAt || (a.rfqId < b.rfqId ? 1 : -1));
  const offset = Math.max(0, opts.offset);
  const limit = Math.max(0, opts.limit);
  return { quotes: matched.slice(offset, offset + limit), total: matched.length, offset, limit };
}

export class Book {
  private rows: QuoteRow[] = [];
  private readonly usedIds = new Set<string>();
  private readonly file: string;
  private writing: Promise<void> = Promise.resolve();

  private constructor(file: string) {
    this.file = file;
  }

  static async open(dir: string): Promise<Book> {
    await mkdir(dir, { recursive: true });
    const book = new Book(path.join(dir, "book.json"));
    try {
      const parsed = JSON.parse(await readFile(book.file, "utf8")) as FileShape;
      book.rows = Array.isArray(parsed.quotes) ? parsed.quotes : [];
      for (const id of parsed.usedIds ?? []) {
        if (typeof id === "string" && id) book.recordUsed(id);
      }
      for (const row of book.rows) {
        if (row?.rfqId) book.recordUsed(row.rfqId);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return book;
  }

  private recordUsed(rfqId: string): void {
    if (this.usedIds.has(rfqId)) return;
    while (this.usedIds.size >= MAX_USED_RFQ_IDS) {
      const oldest = this.usedIds.values().next().value;
      if (oldest === undefined) break;
      this.usedIds.delete(oldest);
    }
    this.usedIds.add(rfqId);
  }

  /** True if `rfqId` has ever been issued (live, expired, or filled/pruned). */
  hasUsed(rfqId: string): boolean {
    return this.usedIds.has(rfqId) || this.rows.some((row) => row.rfqId === rfqId);
  }

  get(rfqId: string): QuoteRow | undefined {
    return this.rows.find((row) => row.rfqId === rfqId);
  }

  list(): QuoteRow[] {
    return this.rows;
  }

  /** Remove quotes that can no longer fill or count toward exposure. */
  prune(now: number): QuoteRow[] {
    const removed: QuoteRow[] = [];
    const kept: QuoteRow[] = [];
    for (const row of this.rows) {
      if (finishedQuote(row, now)) removed.push(row);
      else kept.push(row);
    }
    if (removed.length) this.rows = kept;
    return removed;
  }

  /** Track notional collateral exposure across open and active filled vaults. */
  exposure(now: number): { total: bigint; byStrike: Map<string, bigint> } {
    const byStrike = new Map<string, bigint>();
    let total = 0n;
    for (const row of this.rows) {
      const counted = (row.status === "open" && row.deadline > now)
        || (row.status === "filled" && Boolean(row.fillTxid) && row.expiry > now);
      if (!counted) continue;
      const amount = BigInt(row.collateral);
      total += amount;
      byStrike.set(row.strike, (byStrike.get(row.strike) ?? 0n) + amount);
    }
    return { total, byStrike };
  }

  /** One rfqId, forever. Refuses reuse of any previously issued id (live, expired, or filled). */
  hold(row: QuoteRow, caps: Caps, now: number): boolean {
    if (this.hasUsed(row.rfqId)) return false;
    const amount = BigInt(row.collateral);
    const { total, byStrike } = this.exposure(now);
    const strike = (byStrike.get(row.strike) ?? 0n) + amount;
    if (strike > caps.perStrike || total + amount > caps.total) return false;
    this.rows.push(row);
    this.recordUsed(row.rfqId);
    return true;
  }

  mark(rfqId: string, status: QuoteStatus, fillTxid?: string): QuoteRow | undefined {
    const row = this.get(rfqId);
    if (!row) return undefined;
    row.status = status;
    if (fillTxid) row.fillTxid = fillTxid;
    this.recordUsed(rfqId);
    return row;
  }

  async save(): Promise<void> {
    const run = this.writing.then(() => writeJsonFile(this.file, {
      quotes: this.rows,
      usedIds: [...this.usedIds],
    }));
    this.writing = run.then(() => undefined, () => undefined);
    return run;
  }
}
