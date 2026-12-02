import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { parsePosition, type OptionPosition } from "../protocol/messages.ts";
import { writeJsonFile } from "../protocol/sqlite-storage.ts";

type FileShape = {
  settled: { id: string; txid: string }[];
  positions?: OptionPosition[];
};

/**
 * Vaults this process has already progressed. A restart will not submit the same settle again.
 */
export class Progress {
  private readonly done = new Map<string, string>();
  private readonly seen = new Map<string, OptionPosition>();
  private readonly file: string;
  private writing: Promise<void> = Promise.resolve();

  private constructor(file: string) {
    this.file = file;
  }

  static async open(dir: string): Promise<Progress> {
    await mkdir(dir, { recursive: true });
    const progress = new Progress(path.join(dir, "progress.json"));
    try {
      const parsed = JSON.parse(await readFile(progress.file, "utf8")) as FileShape;
      for (const row of parsed.settled ?? []) {
        if (row && typeof row.id === "string" && typeof row.txid === "string" && row.id && row.txid) {
          progress.done.set(row.id, row.txid);
        }
      }
      for (const row of parsed.positions ?? []) {
        const position = parsePosition(row);
        if (position) progress.seen.set(position.rfq_id, position);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return progress;
  }

  has(id: string): boolean {
    return this.done.has(id);
  }

  ids(): ReadonlySet<string> {
    return new Set(this.done.keys());
  }

  txid(id: string): string | undefined {
    return this.done.get(id);
  }

  note(id: string, txid: string): void {
    if (!id || !txid || txid.length > 128) return;
    if (!this.done.has(id)) this.done.set(id, txid);
  }

  remember(position: OptionPosition): boolean {
    const prior = this.seen.get(position.rfq_id);
    if (prior && prior.fill_txid === position.fill_txid && prior.vault_address === position.vault_address) return false;
    this.seen.set(position.rfq_id, position);
    return true;
  }

  positions(): OptionPosition[] {
    return [...this.seen.values()];
  }

  async save(): Promise<void> {
    const run = this.writing.then(() => writeJsonFile(this.file, {
      settled: [...this.done.entries()].map(([id, txid]) => ({ id, txid })),
      positions: [...this.seen.values()],
    }));
    this.writing = run.then(() => undefined, () => undefined);
    return run;
  }
}
