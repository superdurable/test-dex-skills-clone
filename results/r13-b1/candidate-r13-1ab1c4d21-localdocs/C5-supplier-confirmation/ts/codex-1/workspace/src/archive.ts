import { DatabaseSync } from "node:sqlite";
import { orderState, type OrderState, type Outcome } from "./order.js";

export class OutcomeArchive {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    this.database = new DatabaseSync(path);
    this.database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS purchase_orders (
        number TEXT PRIMARY KEY,
        outcome TEXT NOT NULL,
        fulfilment_number TEXT
      ) STRICT;
    `);
  }

  recordOutcome(number: string, outcome: Outcome): void {
    this.database.prepare(`
      INSERT INTO purchase_orders (number, outcome) VALUES (?, ?)
      ON CONFLICT (number) DO NOTHING
    `).run(number, JSON.stringify(outcome));
    const previous = this.read(number);
    if (!previous || previous.status !== outcome.status ||
        ("note" in outcome && previous.note !== outcome.note) ||
        ("reason" in outcome && previous.reason !== outcome.reason)) {
      throw new Error(`Archived outcome for ${number} differs from its Dex decision`);
    }
  }

  recordReceipt(number: string, receipt: string): string {
    const row = this.database.prepare(`
      UPDATE purchase_orders
      SET fulfilment_number = COALESCE(fulfilment_number, ?)
      WHERE number = ?
      RETURNING fulfilment_number
    `).get(receipt, number);
    if (typeof row?.fulfilment_number !== "string") {
      throw new Error(`No archived purchase order for receipt ${number}`);
    }
    return row.fulfilment_number;
  }

  read(number: string): OrderState | undefined {
    const row = this.database.prepare(`
      SELECT outcome, fulfilment_number FROM purchase_orders WHERE number = ?
    `).get(number);
    if (!row) return undefined;
    return orderState(
      number,
      JSON.parse(row.outcome as string) as Outcome,
      typeof row.fulfilment_number === "string" ? row.fulfilment_number : undefined,
    );
  }

  close(): void {
    this.database.close();
  }
}
