import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { Client, Registry, StepExecutionId, TimerId, openBlobCache } from "@superdurable/dex";
import { fixedFulfilmentService, startPurchaseOrderApplication, type PurchaseOrderController } from "../src/controller.js";
import { PurchaseOrderFlow, type PurchaseOrder } from "../src/purchase-order-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const handOffs: string[] = [];
let controller: PurchaseOrderController;

before(async () => {
  controller = await startPurchaseOrderApplication(serverAddress, {
    handOffPurchaseOrder: async (order, key) => {
      handOffs.push(order.purchaseOrderId);
      return fixedFulfilmentService.handOffPurchaseOrder(order, key);
    },
  });
});
after(async () => controller.stop());

const newOrder = (): PurchaseOrder => ({
  purchaseOrderId: randomUUID(), supplierId: "s1", buyerId: "b1", description: "100 bolts",
});

async function eventually<T>(read: () => Promise<T | undefined>, done: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const v = await read();
    if (v !== undefined && done(v)) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("condition not reached");
}
const final = (id: string) =>
  eventually(() => controller.getPurchaseOrderState(id), (s) => s.outcome !== "pending");

test("starts pending, confirmation is handed to fulfilment, later answers change nothing", async () => {
  const o = newOrder();
  await controller.placePurchaseOrder(o);
  await controller.placePurchaseOrder(o); // retry is safe
  assert.equal((await controller.getPurchaseOrderState(o.purchaseOrderId))?.outcome, "pending");
  assert.deepEqual(await controller.confirmPurchaseOrder(o.purchaseOrderId, "ok"), { accepted: true, outcome: "pending" });
  const s = await final(o.purchaseOrderId);
  assert.equal(s.outcome, "confirmed");
  assert.equal(s.note, "ok");
  await eventually(() => controller.getPurchaseOrderState(o.purchaseOrderId), (x) => x.fulfilmentReference !== undefined);
  assert.equal(handOffs.filter((x) => x === o.purchaseOrderId).length, 1);
  assert.equal((await controller.declinePurchaseOrder(o.purchaseOrderId, "late")).accepted, false);
  assert.equal((await controller.cancelPurchaseOrder(o.purchaseOrderId, "b1", "late")).outcome, "confirmed");
  assert.equal((await controller.getPurchaseOrderState(o.purchaseOrderId))?.outcome, "confirmed");
});

test("decline closes without fulfilment; late confirmation is ignored", async () => {
  const o = newOrder();
  await controller.placePurchaseOrder(o);
  await controller.declinePurchaseOrder(o.purchaseOrderId, "no stock");
  const s = await final(o.purchaseOrderId);
  assert.equal(s.outcome, "declined");
  assert.equal(s.note, "no stock");
  const late = await controller.confirmPurchaseOrder(o.purchaseOrderId, "oops");
  assert.deepEqual(late, { accepted: false, outcome: "declined" });
  assert.equal((await controller.getPurchaseOrderState(o.purchaseOrderId))?.outcome, "declined");
  assert.ok(!handOffs.includes(o.purchaseOrderId));
});

test("buyer cancels a waiting order right away", async () => {
  const o = newOrder();
  await controller.placePurchaseOrder(o);
  assert.equal((await controller.cancelPurchaseOrder(o.purchaseOrderId, "b1", "changed mind")).accepted, true);
  const s = await final(o.purchaseOrderId);
  assert.equal(s.outcome, "cancelled");
  assert.equal(s.cancellationReason, "buyer-request");
  assert.equal((await controller.confirmPurchaseOrder(o.purchaseOrderId, "x")).accepted, false);
});

test("48 hour deadline cancels automatically (timer skipped)", async () => {
  const flow = new PurchaseOrderFlow(fixedFulfilmentService);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: `/tmp/po-test-cache-${randomUUID()}`, maxBytes: 16 << 20 });
  const operator = new Client(registry, cache, { serverAddress });
  try {
    const o = newOrder();
    await controller.placePurchaseOrder(o);
    const flowId = `purchase-order-${o.purchaseOrderId}`;
    // The start Step's WaitFor commits asynchronously; retry the skip until it is pending.
    let skipped = false;
    for (let i = 0; i < 50 && !skipped; i++) {
      try {
        await operator.skipTimer(flowId, StepExecutionId.of("AwaitSupplierAnswer", 1), TimerId.byConditionId("supplier-answer-deadline"));
        skipped = true;
      } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(skipped);
    const s = await final(o.purchaseOrderId);
    assert.equal(s.outcome, "cancelled");
    assert.equal(s.cancellationReason, "supplier-answer-timeout");
    assert.equal((await controller.confirmPurchaseOrder(o.purchaseOrderId, "late")).outcome, "cancelled");
  } finally {
    await operator.close();
    cache.close();
  }
});
