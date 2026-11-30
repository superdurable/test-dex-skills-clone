import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExportPage } from "./catalog.js";

export class PageSpool {
  private readonly db: DatabaseSync;
  private cached?: { runId: string; pageNumber: number; page: ExportPage };

  constructor(filename: string) {
    mkdirSync(dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS export_pages (
        run_id TEXT NOT NULL,
        page_number INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (run_id, page_number)
      );
    `);
  }

  find(runId: string, pageNumber: number): ExportPage | undefined {
    const row = this.db.prepare(
      "SELECT payload FROM export_pages WHERE run_id = ? AND page_number = ?",
    ).get(runId, pageNumber);
    return row === undefined ? undefined : JSON.parse(String(row.payload)) as ExportPage;
  }

  save(runId: string, pageNumber: number, page: ExportPage): ExportPage {
    const result = this.db.prepare(
      "INSERT INTO export_pages VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    ).run(runId, pageNumber, JSON.stringify(page));
    // An overlapping attempt may already have saved this page. Reuse that immutable version.
    return result.changes === 1 ? page : this.get(runId, pageNumber);
  }

  get(runId: string, pageNumber: number): ExportPage {
    if (this.cached?.runId === runId && this.cached.pageNumber === pageNumber) {
      return this.cached.page;
    }
    const page = this.find(runId, pageNumber);
    if (page === undefined) {
      throw new Error(`Missing staged export page ${pageNumber} for run ${runId}`);
    }
    this.cached = { runId, pageNumber, page };
    return page;
  }

  close(): void {
    this.db.close();
  }
}
