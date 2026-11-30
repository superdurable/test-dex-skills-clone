import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { PurchaseOrderController } from "../src/controller.js";

const address = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
let dir: string;
let c: PurchaseOrderController;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "po-"));
  c = await PurchaseOrderController.create(address, dir);
});
after(async () => {
  await c.stop();
  await rm(dir, { recursive: true, force: true });
});
const id = () => `t-${randomUUID()}`;

test("confirmation hands off to fulfilment; late decline is ignored", async () => {
  const po = id();
  await c.placePurchaseOrder(po, "s1");
  assert.equal((await c.getPurchaseOrderState(po)).outcome, "pending");
  assert.equal((await c.confirmPurchaseOrder(po, "ok")).accepted, true);
  await c.waitUntilClosed(po, 30_000);
  const late = await c.declinePurchaseOrder(po, "too late");
  assert.equal(late.accepted, false);
  assert.deepEqual(late.state, { outcome: "confirmed", note: "ok", fulfilmentId: `FUL-${po}` });
});

test("decline closes the order", async () => {
  const po = id();
  await c.placePurchaseOrder(po, "s1");
  await c.declinePurchaseOrder(po, "no stock");
  await c.waitUntilClosed(po, 30_000);
  assert.equal((await c.confirmPurchaseOrder(po, "x")).accepted, false);
  assert.equal((await c.getPurchaseOrderState(po)).outcome, "declined");
});

test("48 hours running out cancels; later confirmation changes nothing", async () => {
  const po = id();
  await c.placePurchaseOrder(po, "s1");
  await c.expireAnswerWindow(po);
  await c.waitUntilClosed(po, 30_000);
  const r = await c.confirmPurchaseOrder(po, "late");
  assert.equal(r.accepted, false);
  assert.equal(r.state.outcome, "cancelled");
});

test("buyer cancels a waiting order", async () => {
  const po = id();
  await c.placePurchaseOrder(po, "s1");
  assert.equal((await c.cancelPurchaseOrder(po, "sourced elsewhere")).accepted, true);
  await c.waitUntilClosed(po, 30_000);
  assert.equal((await c.getPurchaseOrderState(po)).outcome, "cancelled");
});
