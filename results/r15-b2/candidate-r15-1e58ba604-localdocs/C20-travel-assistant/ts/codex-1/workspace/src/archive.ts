import { DatabaseSync } from "node:sqlite";
import type { HistoryEntry } from "./domain.js";

export interface HistoryPage {
  entries: HistoryEntry[];
  nextBefore: number | null;
}

export class TranscriptArchive {
  private readonly database: DatabaseSync;
  private readonly insert;
  private readonly select;
  private readonly page;

  constructor(path: string) {
    this.database = new DatabaseSync(path);
    this.database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS transcript (
        conversation TEXT NOT NULL,
        seq INTEGER NOT NULL,
        entry TEXT NOT NULL,
        PRIMARY KEY (conversation, seq)
      ) WITHOUT ROWID;
    `);
    this.insert = this.database.prepare(
      "INSERT INTO transcript VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    );
    this.select = this.database.prepare("SELECT entry FROM transcript WHERE conversation = ? AND seq = ?");
    this.page = this.database.prepare(
      "SELECT entry FROM transcript WHERE conversation = ? AND seq <= ? ORDER BY seq DESC LIMIT ?",
    );
  }

  append(conversation: string, entries: HistoryEntry[]): void {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const entry of entries) {
        const json = JSON.stringify(entry);
        const result = this.insert.run(conversation, entry.seq, json);
        if (result.changes === 0 && this.select.get(conversation, entry.seq)?.entry !== json) {
          throw new Error(`Archive conflict at transcript entry ${entry.seq}`);
        }
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  read(conversation: string, through: number, limit: number): HistoryEntry[] {
    return this.page.all(conversation, through, limit).map((row) =>
      JSON.parse(row.entry as string) as HistoryEntry,
    );
  }

  close(): void {
    this.database.close();
  }
}
