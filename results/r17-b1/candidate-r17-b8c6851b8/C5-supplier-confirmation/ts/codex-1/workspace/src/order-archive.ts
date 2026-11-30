import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Handoff, Outcome, Placement } from "./purchase-order.js";

export type FinalOrder = Placement & Outcome & { fulfilment?: Handoff };

export class OrderArchive {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS final_orders (
        purchase_order_number TEXT PRIMARY KEY,
        snapshot TEXT NOT NULL
      ) STRICT;
    `);
  }

  read(orderNumber: string): FinalOrder | undefined {
    const row = this.database.prepare(
      "SELECT snapshot FROM final_orders WHERE purchase_order_number = ?",
    ).get(orderNumber);
    return typeof row?.snapshot === "string" ? JSON.parse(row.snapshot) as FinalOrder : undefined;
  }

  record(order: FinalOrder): void {
    const snapshot = JSON.stringify(order);
    this.database.prepare(`
      INSERT INTO final_orders (purchase_order_number, snapshot) VALUES (?, ?)
      ON CONFLICT (purchase_order_number) DO NOTHING
    `).run(order.purchase_order_number, snapshot);

    const recorded = this.read(order.purchase_order_number);
    if (JSON.stringify(recorded) !== snapshot) {
      throw new Error("Purchase order archive already has a different outcome");
    }
  }

  close(): void {
    this.database.close();
  }
}
