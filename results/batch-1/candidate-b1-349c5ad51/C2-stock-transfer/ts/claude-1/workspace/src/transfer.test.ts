import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startApplication } from "./app.ts";
import type { WarehouseService } from "./warehouse-service.ts";

// In-memory warehouse that applies each reference once, like the real system.
function memoryWarehouse(stock: Record<string, number>, rejectRemove = false) {
  const seen = new Set<string>();
  const ledger: string[] = [];
  const service: WarehouseService = {
    async getStockLevel(w) { return stock[w] ?? 0; },
    async writeLedgerNote(ref, n) { if (!seen.has(ref)) { seen.add(ref); ledger.push(`${n.warehouseId}:${n.kind}`); } },
    async removeUnits(ref, s) {
      if (rejectRemove) return "insufficient-stock";
      if (!seen.has(ref)) { seen.add(ref); stock[s.warehouseId] -= s.quantity; }
      return "applied";
    },
    async addUnits(ref, s) { if (!seen.has(ref)) { seen.add(ref); stock[s.warehouseId] = (stock[s.warehouseId] ?? 0) + s.quantity; } return "applied"; },
  };
  return { service, ledger, stock };
}

async function run(warehouse: ReturnType<typeof memoryWarehouse>, quantity: number) {
  const dir = await mkdtemp(join(tmpdir(), "transfer-test-"));
  const app = await startApplication({ serverAddress: "127.0.0.1:8801", blobCacheDirectory: dir, warehouseService: warehouse.service });
  try {
    const transferId = `t-${randomUUID()}`;
    await app.controller.requestTransfer({ transferId, productId: "p", sourceWarehouseId: "a", destinationWarehouseId: "b", quantity });
    for (let i = 0; i < 60; i++) {
      const state = await app.controller.getTransferState(transferId);
      if (state.status !== "in-progress") return state;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("transfer did not settle");
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test("completes and moves stock", async () => {
  const w = memoryWarehouse({ a: 10, b: 0 });
  assert.equal((await run(w, 4)).status, "completed");
  assert.deepEqual(w.stock, { a: 6, b: 4 });
  assert.deepEqual(w.ledger, ["a:dispatch", "b:arrival"]);
});

test("refuses without changing anything", async () => {
  const w = memoryWarehouse({ a: 3, b: 0 });
  assert.equal((await run(w, 4)).status, "refused");
  assert.deepEqual(w.stock, { a: 3, b: 0 });
  assert.deepEqual(w.ledger, []);
});

test("source refusal after the dispatch note reverses it and marks failed", async () => {
  const w = memoryWarehouse({ a: 10, b: 0 }, true);
  assert.equal((await run(w, 4)).status, "failed");
  assert.deepEqual(w.stock, { a: 10, b: 0 });
  assert.deepEqual(w.ledger, ["a:dispatch", "a:dispatch-reversal"]);
});
