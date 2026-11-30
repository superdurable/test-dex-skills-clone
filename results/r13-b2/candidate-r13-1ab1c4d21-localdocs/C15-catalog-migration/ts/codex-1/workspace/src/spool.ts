import { DatabaseSync } from "node:sqlite";
import type { CatalogRecord, ExportPage } from "./catalog.js";

interface PageManifest {
  request_cursor: string | null;
  next_cursor: string | null;
  record_count: number;
}

export class ExportSpool {
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;

      CREATE TABLE IF NOT EXISTS export_pages (
        run_id TEXT NOT NULL,
        page_number INTEGER NOT NULL,
        request_cursor TEXT,
        next_cursor TEXT,
        record_count INTEGER NOT NULL,
        PRIMARY KEY (run_id, page_number),
        UNIQUE (run_id, request_cursor)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS export_records (
        run_id TEXT NOT NULL,
        page_number INTEGER NOT NULL,
        record_offset INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (run_id, page_number, record_offset)
      ) WITHOUT ROWID;
    `);
  }

  findPage(runId: string, pageNumber: number): PageManifest | undefined {
    return this.db.prepare(`
      SELECT request_cursor, next_cursor, record_count
      FROM export_pages WHERE run_id = ? AND page_number = ?
    `).get(runId, pageNumber) as PageManifest | undefined;
  }

  stagePage(runId: string, pageNumber: number, cursor: string | null, page: ExportPage): PageManifest {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // An overlapping attempt may have committed this immutable page first.
      const saved = this.findPage(runId, pageNumber);
      if (saved) {
        this.db.exec("COMMIT");
        return saved;
      }
      this.db.prepare(`
        INSERT INTO export_pages VALUES (?, ?, ?, ?, ?)
      `).run(runId, pageNumber, cursor, page.nextCursor, page.records.length);
      const insert = this.db.prepare("INSERT INTO export_records VALUES (?, ?, ?, ?)");
      for (const [offset, record] of page.records.entries()) {
        insert.run(runId, pageNumber, offset, JSON.stringify(record));
      }
      this.db.exec("COMMIT");
      return { request_cursor: cursor, next_cursor: page.nextCursor, record_count: page.records.length };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getRecord(runId: string, pageNumber: number, offset: number): CatalogRecord | undefined {
    const row = this.db.prepare(`
      SELECT payload FROM export_records
      WHERE run_id = ? AND page_number = ? AND record_offset = ?
    `).get(runId, pageNumber, offset);
    return row ? JSON.parse(row.payload as string) as CatalogRecord : undefined;
  }

  discardRecords(runId: string, pageNumber: number): void {
    this.db.prepare("DELETE FROM export_records WHERE run_id = ? AND page_number = ?").run(runId, pageNumber);
  }

  close(): void {
    this.db.close();
  }
}
