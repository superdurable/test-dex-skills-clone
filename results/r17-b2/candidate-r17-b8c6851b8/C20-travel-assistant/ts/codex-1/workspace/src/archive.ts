import { DatabaseSync } from "node:sqlite";
import type { Entry } from "./domain.js";

export class TranscriptArchive {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS transcript (
        flow_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        entry TEXT NOT NULL,
        PRIMARY KEY (flow_id, sequence)
      ) WITHOUT ROWID;
    `);
  }

  store(flowId: string, entries: Entry[]): void {
    const insert = this.db.prepare(
      "INSERT INTO transcript VALUES (?, ?, ?) ON CONFLICT(flow_id, sequence) DO NOTHING",
    );
    const read = this.db.prepare("SELECT entry FROM transcript WHERE flow_id = ? AND sequence = ?");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const entry of entries) {
        const value = JSON.stringify(entry);
        if (!insert.run(flowId, entry.sequence, value).changes
          && read.get(flowId, entry.sequence)?.entry !== value) {
          throw new Error(`Transcript entry conflict at sequence ${entry.sequence}`);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  page(flowId: string, before: number, through: number, limit: number): Entry[] {
    const rows = this.db.prepare(`
      SELECT entry FROM transcript WHERE flow_id = ? AND sequence < ? AND sequence <= ?
      ORDER BY sequence DESC LIMIT ?
    `).all(flowId, before, through, limit);
    const newest = Math.min(before - 1, through);
    const entries = rows.map((row) => JSON.parse(String(row.entry)) as Entry);
    if (entries.length !== Math.min(newest, limit)
      || entries.some((entry, index) => entry.sequence !== newest - index)) {
      throw new Error("Transcript archive is missing committed entries");
    }
    return entries;
  }

  close(): void {
    this.db.close();
  }
}
