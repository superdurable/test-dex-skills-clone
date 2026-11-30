import { DatabaseSync } from "node:sqlite";
import type { HistoryMessage } from "./types.js";

export class Transcript {
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS travel_messages (
        conversation TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        entry TEXT NOT NULL,
        PRIMARY KEY (conversation, sequence)
      ) WITHOUT ROWID;
    `);
  }

  close(): void {
    this.db.close();
  }

  append(conversation: string, messages: HistoryMessage[]): void {
    const insert = this.db.prepare(`
      INSERT INTO travel_messages (conversation, sequence, entry) VALUES (?, ?, ?)
      ON CONFLICT(conversation, sequence) DO NOTHING
    `);
    const verify = this.db.prepare("SELECT entry FROM travel_messages WHERE conversation = ? AND sequence = ?");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const message of messages) {
        const entry = JSON.stringify(message);
        const result = insert.run(conversation, message.sequence, entry);
        if (result.changes === 0 && verify.get(conversation, message.sequence)?.entry !== entry) {
          throw new Error(`Transcript conflict at sequence ${message.sequence}`);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  page(conversation: string, through: number, before: number, limit: number): HistoryMessage[] {
    return this.db.prepare(`
      SELECT entry FROM travel_messages
      WHERE conversation = ? AND sequence <= ? AND sequence < ?
      ORDER BY sequence DESC LIMIT ?
    `).all(conversation, through, before, limit)
      .map(row => JSON.parse(String(row.entry)) as HistoryMessage);
  }
}
