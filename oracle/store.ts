import { existsSync } from "node:fs";
import { mkdir, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

export type StoredSample = {
  /** USD cents derived from the DIA price. */
  price: string;
  time: number;
  /** 18-decimal DIA price. */
  raw?: string;
  nonce?: string;
  intentExpiry?: number;
  /** 64-byte r||s, hex. */
  sig?: string;
};

/** Samples older than this are dropped. A day of one-minute prints. */
export const SAMPLE_HISTORY_S = 24 * 60 * 60;
/** Fixings older than this are pruned (7 days > 24h OptionVault voidAfter). */
export const FIXING_HISTORY_S = 7 * 24 * 60 * 60;
/** Fallback wait past `expiry + expiryLag` if DIA hasn't emitted a post-window print yet. */
export const FIXING_GRACE_S = 30;

export function pruneSamples(samples: readonly StoredSample[], now: number): StoredSample[] {
  const cutoff = now - SAMPLE_HISTORY_S;
  return samples.filter((sample) => sample.time >= cutoff);
}

export function pruneFixings(fixings: readonly StoredFixing[], now: number): StoredFixing[] {
  const cutoff = now - FIXING_HISTORY_S;
  return fixings.filter((fixing) => fixing.expiry >= cutoff);
}

export type StoredFixing = {
  expiry: number;
  price: string;
  /** Sample time signed for this expiry. */
  time: number;
  raw: string;
  nonce: string;
  intentExpiry: number;
  sig: string;
  /** 64-byte BIP340 Schnorr signature from `oraclePk` over `btcUsdFixDigest`. */
  oracleSig: string;
};

export type StoredHashpriceAttestation = {
  startBlock: number;
  endBlock: number;
  /** Realized sats earned per 1 PH/s across `[startBlock, endBlock)`. */
  hashprice: string;
  /** 64-byte BIP340 Schnorr signature from `oraclePk` over `hashpriceAttestationDigest`. */
  oracleSig: string;
  attestedAt: number;
};

export type StoredHashpriceRange = {
  startBlock: number;
  endBlock: number;
  registeredAt: number;
};

export type StoredBitcoinBlock = {
  height: number;
  rewardSats: number;
  difficulty: number;
};

/** Maximum pending (unattested) hashprice block ranges registered at once. */
export const MAX_HASHPRICE_RANGES = 1_000;

/**
 * The canonical sample for an expiry: the newest print strictly inside `[expiry, expiry + expiryLag]`.
 * Both `OptionVault` and `TokenizedPool` reject any sample outside this window.
 */
export function chooseSample<T extends { time: number }>(samples: readonly T[], expiry: number, expiryLag: number): T | null {
  const hi = expiry + expiryLag;
  const close = samples.filter((sample) => sample.time >= expiry && sample.time <= hi);
  if (!close.length) return null;
  return close.reduce((best, sample) => (sample.time >= best.time ? sample : best));
}

/**
 * True once the close window `[expiry, expiry + expiryLag]` can safely freeze without racing a late print:
 * either the monotonic DIA feed has already delivered a print strictly past `expiry + expiryLag`,
 * or `graceS` seconds have elapsed past `expiry + expiryLag`.
 */
export function windowSettled(
  samples: readonly { time: number }[],
  expiry: number,
  expiryLag: number,
  now: number,
  graceS = FIXING_GRACE_S,
): boolean {
  const closeEnd = expiry + expiryLag;
  if (now < closeEnd) return false;
  if (now >= closeEnd + graceS) return true;
  return samples.some((sample) => sample.time > closeEnd);
}

export type OracleFile = {
  samples: StoredSample[];
  fixings: StoredFixing[];
};

function normalizeSample(value: unknown): StoredSample | null {
  if (!value || typeof value !== "object") return null;
  const sample = value as StoredSample;
  if (typeof sample.price !== "string" || typeof sample.time !== "number") return null;
  return {
    price: sample.price,
    time: sample.time,
    ...(typeof sample.raw === "string" ? { raw: sample.raw } : {}),
    ...(typeof sample.nonce === "string" ? { nonce: sample.nonce } : {}),
    ...(typeof sample.intentExpiry === "number" ? { intentExpiry: sample.intentExpiry } : {}),
    ...(typeof sample.sig === "string" ? { sig: sample.sig } : {}),
  };
}

function normalizeFixing(value: unknown): StoredFixing | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Partial<StoredFixing>;
  if (
    typeof row.expiry !== "number"
    || typeof row.price !== "string"
    || typeof row.time !== "number"
    || typeof row.raw !== "string"
    || typeof row.nonce !== "string"
    || typeof row.intentExpiry !== "number"
    || typeof row.sig !== "string"
    || typeof row.oracleSig !== "string"
  ) {
    return null;
  }
  return {
    expiry: row.expiry,
    price: row.price,
    time: row.time,
    raw: row.raw,
    nonce: row.nonce,
    intentExpiry: row.intentExpiry,
    sig: row.sig,
    oracleSig: row.oracleSig,
  };
}

type SampleRow = {
  price: string;
  time: number;
  raw: string | null;
  nonce: string | null;
  intent_expiry: number | null;
  sig: string | null;
};

type FixingRow = {
  expiry: number;
  price: string;
  time: number;
  raw: string;
  nonce: string;
  intent_expiry: number;
  sig: string;
  oracle_sig: string;
};

type HashpriceAttestationRow = {
  start_block: number;
  end_block: number;
  hashprice: string;
  oracle_sig: string;
  attested_at: number;
};

function rowToSample(row: SampleRow): StoredSample {
  return {
    price: row.price,
    time: row.time,
    ...(row.raw != null ? { raw: row.raw } : {}),
    ...(row.nonce != null ? { nonce: row.nonce } : {}),
    ...(row.intent_expiry != null ? { intentExpiry: row.intent_expiry } : {}),
    ...(row.sig != null ? { sig: row.sig } : {}),
  };
}

function rowToFixing(row: FixingRow): StoredFixing {
  return {
    expiry: row.expiry,
    price: row.price,
    time: row.time,
    raw: row.raw,
    nonce: row.nonce,
    intentExpiry: row.intent_expiry,
    sig: row.sig,
    oracleSig: row.oracle_sig,
  };
}

function rowToHashpriceAttestation(row: HashpriceAttestationRow): StoredHashpriceAttestation {
  return {
    startBlock: row.start_block,
    endBlock: row.end_block,
    hashprice: row.hashprice,
    oracleSig: row.oracle_sig,
    attestedAt: row.attested_at,
  };
}

/**
 * Crash-safe SQLite WAL oracle store (`synchronous = FULL`, `PRIMARY KEY (expiry)` anti-equivocation).
 * Automatically performs a one-time atomic import from legacy `oracle.json` on first open.
 */
export class OracleStore {
  readonly file: string;
  private readonly db: DatabaseSync;
  private closed = false;

  private readonly stmtInsertSample: StatementSync;
  private readonly stmtGetSamples: StatementSync;
  private readonly stmtLatestSample: StatementSync;
  private readonly stmtSampleCount: StatementSync;
  private readonly stmtHasSampleAfter: StatementSync;
  private readonly stmtChooseStrictSample: StatementSync;
  private readonly stmtDueCandidates: StatementSync;
  private readonly stmtGetFixing: StatementSync;
  private readonly stmtInsertFixing: StatementSync;
  private readonly stmtRecentFixings: StatementSync;
  private readonly stmtFixingCount: StatementSync;
  private readonly stmtPruneSamples: StatementSync;
  private readonly stmtPruneFixings: StatementSync;
  private readonly stmtGetHpAttestation: StatementSync;
  private readonly stmtInsertHpAttestation: StatementSync;
  private readonly stmtHpAttestationCount: StatementSync;
  private readonly stmtGetHpRange: StatementSync;
  private readonly stmtInsertHpRange: StatementSync;
  private readonly stmtPendingHpRanges: StatementSync;
  private readonly stmtGetBlocks: StatementSync;
  private readonly stmtInsertBlock: StatementSync;

  constructor(file: string) {
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS samples (
        time INTEGER NOT NULL,
        raw_key TEXT NOT NULL,
        price TEXT NOT NULL,
        raw TEXT,
        nonce TEXT,
        intent_expiry INTEGER,
        sig TEXT,
        PRIMARY KEY (time, raw_key)
      );
      CREATE INDEX IF NOT EXISTS idx_samples_time ON samples(time);

      CREATE TABLE IF NOT EXISTS fixings (
        expiry INTEGER PRIMARY KEY,
        price TEXT NOT NULL,
        time INTEGER NOT NULL,
        raw TEXT NOT NULL,
        nonce TEXT NOT NULL,
        intent_expiry INTEGER NOT NULL,
        sig TEXT NOT NULL,
        oracle_sig TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hashprice_attestations (
        start_block INTEGER NOT NULL,
        end_block INTEGER NOT NULL,
        hashprice TEXT NOT NULL,
        oracle_sig TEXT NOT NULL,
        attested_at INTEGER NOT NULL,
        PRIMARY KEY (start_block, end_block)
      );

      CREATE TABLE IF NOT EXISTS hashprice_ranges (
        start_block INTEGER NOT NULL,
        end_block INTEGER NOT NULL,
        registered_at INTEGER NOT NULL,
        PRIMARY KEY (start_block, end_block)
      );

      CREATE TABLE IF NOT EXISTS bitcoin_blocks (
        height INTEGER PRIMARY KEY,
        reward_sats INTEGER NOT NULL,
        difficulty REAL NOT NULL
      );
    `);

    this.stmtInsertSample = this.db.prepare(
      `INSERT OR IGNORE INTO samples (time, raw_key, price, raw, nonce, intent_expiry, sig)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtGetSamples = this.db.prepare(
      `SELECT price, time, raw, nonce, intent_expiry, sig
       FROM samples
       WHERE time >= ? AND time <= ?
       ORDER BY time DESC, raw_key DESC
       LIMIT ?`,
    );
    this.stmtLatestSample = this.db.prepare(
      `SELECT price, time, raw, nonce, intent_expiry, sig
       FROM samples
       ORDER BY time DESC, raw_key DESC
       LIMIT 1`,
    );
    this.stmtSampleCount = this.db.prepare(`SELECT COUNT(*) AS count FROM samples`);
    this.stmtHasSampleAfter = this.db.prepare(`SELECT 1 AS found FROM samples WHERE time > ? LIMIT 1`);
    this.stmtChooseStrictSample = this.db.prepare(
      `SELECT price, time, raw, nonce, intent_expiry, sig
       FROM samples
       WHERE time >= ? AND time <= ?
         AND raw IS NOT NULL AND nonce IS NOT NULL AND intent_expiry IS NOT NULL AND sig IS NOT NULL
       ORDER BY time DESC, raw_key DESC
       LIMIT 1`,
    );
    this.stmtDueCandidates = this.db.prepare(
      `SELECT DISTINCT (time - (time % CAST(? AS INTEGER))) AS expiry
       FROM samples
       WHERE time > 1800
         AND (time % CAST(? AS INTEGER)) <= CAST(? AS INTEGER)
         AND raw IS NOT NULL AND nonce IS NOT NULL AND intent_expiry IS NOT NULL AND sig IS NOT NULL
         AND (time - (time % CAST(? AS INTEGER))) + CAST(? AS INTEGER) <= CAST(? AS INTEGER)
         AND NOT EXISTS (
           SELECT 1 FROM fixings f
           WHERE f.expiry = (samples.time - (samples.time % CAST(? AS INTEGER)))
         )
       ORDER BY expiry ASC`,
    );
    this.stmtGetFixing = this.db.prepare(
      `SELECT expiry, price, time, raw, nonce, intent_expiry, sig, oracle_sig
       FROM fixings
       WHERE expiry = ?`,
    );
    this.stmtInsertFixing = this.db.prepare(
      `INSERT OR IGNORE INTO fixings (expiry, price, time, raw, nonce, intent_expiry, sig, oracle_sig)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtRecentFixings = this.db.prepare(
      `SELECT expiry, price, time, raw, nonce, intent_expiry, sig, oracle_sig
       FROM fixings
       ORDER BY expiry DESC
       LIMIT ?`,
    );
    this.stmtFixingCount = this.db.prepare(`SELECT COUNT(*) AS count FROM fixings`);
    this.stmtPruneSamples = this.db.prepare(`DELETE FROM samples WHERE time < ?`);
    this.stmtPruneFixings = this.db.prepare(`DELETE FROM fixings WHERE expiry < ?`);
    this.stmtGetHpAttestation = this.db.prepare(
      `SELECT start_block, end_block, hashprice, oracle_sig, attested_at
       FROM hashprice_attestations
       WHERE start_block = ? AND end_block = ?`,
    );
    this.stmtInsertHpAttestation = this.db.prepare(
      `INSERT OR IGNORE INTO hashprice_attestations (start_block, end_block, hashprice, oracle_sig, attested_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.stmtHpAttestationCount = this.db.prepare(`SELECT COUNT(*) AS count FROM hashprice_attestations`);
    this.stmtGetHpRange = this.db.prepare(
      `SELECT start_block, end_block, registered_at
       FROM hashprice_ranges
       WHERE start_block = ? AND end_block = ?`,
    );
    this.stmtInsertHpRange = this.db.prepare(
      `INSERT OR IGNORE INTO hashprice_ranges (start_block, end_block, registered_at)
       VALUES (?, ?, ?)`,
    );
    this.stmtPendingHpRanges = this.db.prepare(
      `SELECT r.start_block, r.end_block, r.registered_at
       FROM hashprice_ranges r
       WHERE NOT EXISTS (
         SELECT 1 FROM hashprice_attestations a
         WHERE a.start_block = r.start_block AND a.end_block = r.end_block
       )
       ORDER BY r.end_block ASC, r.start_block ASC`,
    );
    this.stmtGetBlocks = this.db.prepare(
      `SELECT height, reward_sats, difficulty
       FROM bitcoin_blocks
       WHERE height >= ? AND height < ?
       ORDER BY height ASC`,
    );
    this.stmtInsertBlock = this.db.prepare(
      `INSERT OR IGNORE INTO bitcoin_blocks (height, reward_sats, difficulty)
       VALUES (?, ?, ?)`,
    );
  }

  journalMode(): string {
    const row = this.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
    return String(row?.journal_mode ?? "").toLowerCase();
  }

  synchronousMode(): number {
    const row = this.db.prepare("PRAGMA synchronous").get() as { synchronous?: number } | undefined;
    return Number(row?.synchronous ?? -1);
  }

  insertSample(sample: StoredSample): boolean {
    const res = this.stmtInsertSample.run(
      sample.time,
      sample.raw ?? sample.price,
      sample.price,
      sample.raw ?? null,
      sample.nonce ?? null,
      sample.intentExpiry ?? null,
      sample.sig ?? null,
    );
    return Number(res.changes) > 0;
  }

  getSamples(from: number, to: number, limit: number): StoredSample[] {
    const rows = this.stmtGetSamples.all(from, to, limit) as unknown as SampleRow[];
    return rows.map(rowToSample);
  }

  latestSample(): StoredSample | null {
    const row = this.stmtLatestSample.get() as unknown as SampleRow | undefined;
    return row ? rowToSample(row) : null;
  }

  sampleCount(): number {
    const row = this.stmtSampleCount.get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  hasSampleAfter(timestamp: number): boolean {
    return this.stmtHasSampleAfter.get(timestamp) != null;
  }

  chooseStrictSample(expiry: number, expiryLag: number): StoredSample | null {
    const row = this.stmtChooseStrictSample.get(expiry, expiry + expiryLag) as unknown as SampleRow | undefined;
    return row ? rowToSample(row) : null;
  }

  dueCandidateExpiries(now: number, expiryLag: number, gridS: number): number[] {
    const rows = this.stmtDueCandidates.all(
      gridS, gridS, expiryLag, gridS, expiryLag, now, gridS,
    ) as unknown as { expiry: number }[];
    return rows.map((row) => Number(row.expiry));
  }

  getFixing(expiry: number): StoredFixing | null {
    const row = this.stmtGetFixing.get(expiry) as unknown as FixingRow | undefined;
    return row ? rowToFixing(row) : null;
  }

  /**
   * Atomically commit a fixing under `PRIMARY KEY (expiry)` anti-equivocation.
   * If a fixing for `row.expiry` already exists, it is preserved untouched and returned.
   */
  insertFixing(row: StoredFixing): StoredFixing {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.stmtInsertFixing.run(
        row.expiry,
        row.price,
        row.time,
        row.raw,
        row.nonce,
        row.intentExpiry,
        row.sig,
        row.oracleSig,
      );
      const committed = this.getFixing(row.expiry);
      this.db.exec("COMMIT");
      if (!committed) throw new Error(`failed to persist fixing for ${row.expiry}`);
      return committed;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  recentFixings(limit = 20): StoredFixing[] {
    const rows = this.stmtRecentFixings.all(limit) as unknown as FixingRow[];
    return rows.map(rowToFixing).reverse();
  }

  fixingCount(): number {
    const row = this.stmtFixingCount.get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  getHashpriceAttestation(startBlock: number, endBlock: number): StoredHashpriceAttestation | null {
    const row = this.stmtGetHpAttestation.get(startBlock, endBlock) as unknown as HashpriceAttestationRow | undefined;
    return row ? rowToHashpriceAttestation(row) : null;
  }

  /**
   * Atomically persist a block-range hashprice attestation under `PRIMARY KEY (start_block, end_block)`.
   * Once signed, an existing attestation is never overwritten (anti-equivocation).
   */
  insertHashpriceAttestation(row: StoredHashpriceAttestation): StoredHashpriceAttestation {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.stmtInsertHpAttestation.run(
        row.startBlock,
        row.endBlock,
        row.hashprice,
        row.oracleSig,
        row.attestedAt,
      );
      const committed = this.getHashpriceAttestation(row.startBlock, row.endBlock);
      this.db.exec("COMMIT");
      if (!committed) throw new Error(`failed to persist hashprice attestation ${row.startBlock}..${row.endBlock}`);
      return committed;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  hashpriceAttestationCount(): number {
    const row = this.stmtHpAttestationCount.get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  getHashpriceRange(startBlock: number, endBlock: number): StoredHashpriceRange | null {
    const row = this.stmtGetHpRange.get(startBlock, endBlock) as
      | { start_block: number; end_block: number; registered_at: number }
      | undefined;
    return row ? { startBlock: row.start_block, endBlock: row.end_block, registeredAt: row.registered_at } : null;
  }

  registerHashpriceRange(startBlock: number, endBlock: number, registeredAt: number): { inserted: boolean; limitReached: boolean } {
    const existing = this.getHashpriceRange(startBlock, endBlock);
    if (existing) return { inserted: false, limitReached: false };
    if (this.pendingHashpriceRanges().length >= MAX_HASHPRICE_RANGES) {
      return { inserted: false, limitReached: true };
    }
    const res = this.stmtInsertHpRange.run(startBlock, endBlock, registeredAt);
    return { inserted: Number(res.changes) > 0, limitReached: false };
  }

  pendingHashpriceRanges(): StoredHashpriceRange[] {
    const rows = this.stmtPendingHpRanges.all() as unknown as Array<{
      start_block: number;
      end_block: number;
      registered_at: number;
    }>;
    return rows.map((row) => ({
      startBlock: row.start_block,
      endBlock: row.end_block,
      registeredAt: row.registered_at,
    }));
  }

  getBlocks(startBlock: number, endBlock: number): StoredBitcoinBlock[] {
    const rows = this.stmtGetBlocks.all(startBlock, endBlock) as unknown as Array<{
      height: number;
      reward_sats: number;
      difficulty: number;
    }>;
    return rows.map((row) => ({
      height: Number(row.height),
      rewardSats: Number(row.reward_sats),
      difficulty: Number(row.difficulty),
    }));
  }

  putBlocks(blocks: readonly StoredBitcoinBlock[]): void {
    if (!blocks.length) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const b of blocks) {
        this.stmtInsertBlock.run(b.height, Math.round(b.rewardSats), b.difficulty);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  prune(now: number): void {
    this.stmtPruneSamples.run(now - SAMPLE_HISTORY_S);
    this.stmtPruneFixings.run(now - FIXING_HISTORY_S);
  }

  importLegacy(file: OracleFile): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const sample of file.samples) this.insertSample(sample);
      for (const fixing of file.fixings) {
        this.stmtInsertFixing.run(
          fixing.expiry,
          fixing.price,
          fixing.time,
          fixing.raw,
          fixing.nonce,
          fixing.intentExpiry,
          fixing.sig,
          fixing.oracleSig,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

function parseLegacyJson(raw: string): OracleFile {
  const parsed = JSON.parse(raw) as Partial<OracleFile>;
  return {
    samples: Array.isArray(parsed.samples)
      ? parsed.samples.map(normalizeSample).filter((sample): sample is StoredSample => sample != null)
      : [],
    fixings: Array.isArray(parsed.fixings)
      ? parsed.fixings.map(normalizeFixing).filter((row): row is StoredFixing => row != null)
      : [],
  };
}

/** Open the SQLite WAL oracle store under `dir`, migrating any legacy `oracle.json` once on first run. */
export async function openOracleStore(dir: string): Promise<OracleStore> {
  await mkdir(dir, { recursive: true });
  const store = new OracleStore(path.join(dir, "oracle.sqlite"));
  const legacyPath = path.join(dir, "oracle.json");
  if (store.sampleCount() === 0 && store.fixingCount() === 0 && existsSync(legacyPath)) {
    try {
      const legacy = parseLegacyJson(await readFile(legacyPath, "utf8"));
      if (legacy.samples.length || legacy.fixings.length) {
        store.importLegacy(legacy);
      }
      await rename(legacyPath, `${legacyPath}.migrated`).catch(() => undefined);
    } catch (err) {
      store.close();
      throw err;
    }
  }
  return store;
}
