import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startApplication } from "../src/app.js";
import type { TransferRequest } from "../src/transfer-flow.js";
import { stubWarehouseApi, type WarehouseApi } from "../src/warehouse.js";

/** Applies each reference once (like the real system) and records net effects. */
class FakeWarehouse implements WarehouseApi {
  public readonly applied = new Map<string, string>();
  public stock = new Map<string, number>([["a", 10], ["b", 0]]);
  public ledger: string[] = [];
  public failOn = new Set<string>(); // operation names that always fail
  private once(ref: string, op: string, effect: () => void) {
    if (this.failOn.has(op)) throw new Error(`${op} unavailable`);
    if (this.applied.has(ref)) return;
    this.applied.set(ref, op);
    effect();
  }
  async getStock(w: string) { return this.stock.get(w) ?? 0; }
  async writeLedgerNote(w: string, ref: string, n: string) { this.once(ref, "note", () => this.ledger.push(`${w}:${n}`)); }
  async reverseLedgerNote(w: string, ref: string, orig: string) { this.once(ref, "reverseNote", () => this.ledger = this.ledger.filter((_, i) => i < 0 && orig)); }
  async removeUnits(w: string, _p: string, q: number, ref: string) { this.once(ref, "remove", () => this.stock.set(w, (this.stock.get(w) ?? 0) - q)); }
  async addUnits(w: string, _p: string, q: number, ref: string) { this.once(ref, w === "b" ? "addDest" : "addSrc", () => this.stock.set(w, (this.stock.get(w) ?? 0) + q)); }
}

async function run(warehouse: WarehouseApi, quantity: number) {
  const dir = await mkdtemp(join(tmpdir(), "transfer-test-"));
  const app = await startApplication({
    serverAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801",
    blobCacheDirectory: dir, warehouse, retryBudget: { stageRetryMs: 3_000, reversalRetryMs: 3_000 },
  });
  try {
    const req: TransferRequest = { transferId: randomUUID(), productId: "p", sourceWarehouseId: "a", destinationWarehouseId: "b", quantity };
    assert.equal(await app.controller.startTransfer(req), "started");
    assert.equal(await app.controller.startTransfer(req), "started"); // replay attaches to the same run
    assert.ok(await app.controller.getTransferStatus(req.transferId));
    return await app.controller.waitForOutcome(req.transferId, 60_000);
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test("completes", async () => {
  const w = new FakeWarehouse();
  assert.equal((await run(w, 4))?.status, "completed");
  assert.deepEqual([w.stock.get("a"), w.stock.get("b")], [6, 4]);
});

test("refuses without changes", async () => {
  const w = new FakeWarehouse();
  assert.equal((await run(w, 11))?.status, "refused");
  assert.equal(w.applied.size, 0);
});

test("reverses and fails when the destination add never succeeds", async () => {
  const w = new FakeWarehouse();
  w.failOn.add("addDest");
  assert.equal((await run(w, 4))?.status, "failed");
  assert.equal(w.stock.get("a"), 10);
  assert.equal(w.stock.get("b"), 0);
  assert.equal(w.ledger.length, 0);
});

void stubWarehouseApi;
