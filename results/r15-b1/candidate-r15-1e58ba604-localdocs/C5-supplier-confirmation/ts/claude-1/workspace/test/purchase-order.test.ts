import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { randomUUID } from "node:crypto";
import { startDexApplication } from "../src/app.js";
import { HttpFulfilmentGateway } from "../src/fulfilment-gateway.js";
import { PurchaseOrders, type PurchaseOrderState } from "../src/purchase-orders.js";

let app: Awaited<ReturnType<typeof startDexApplication>>;
let orders: PurchaseOrders;
before(async () => {
  app = await startDexApplication(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:18801",
    new HttpFulfilmentGateway(process.env.DEX_TEST_SERVICES_URL!));
  orders = new PurchaseOrders(app.client, app.flow);
});
after(async () => { await app.stop(); });

async function until(po: string, pred: (s: PurchaseOrderState) => boolean): Promise<PurchaseOrderState> {
  for (let i = 0; i < 100; i++) {
    const s = await orders.get(po);
    if (s && pred(s)) return s;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("timeout waiting for " + po);
}
const id = () => `PO-${randomUUID()}`;

test("confirm hands over to fulfilment; later decline ignored", async () => {
  const po = id();
  assert.equal(await orders.place(po), "started");
  assert.equal(await orders.place(po), "started"); // idempotent repeat
  assert.equal((await orders.get(po))?.status, "awaiting");
  assert.equal((await orders.confirm(po, "ok"))?.result.accepted, true);
  const s = await until(po, (x) => x.fulfilmentStatus === "handed-over");
  assert.equal(s.status, "confirmed");
  assert.match(s.fulfilmentNumber!, /^FUL-/);
  const late = await orders.decline(po, "nope");
  assert.equal(late?.result.accepted, false);
  assert.equal((await orders.get(po))?.status, "confirmed");
});

test("decline closes; late confirm and cancel ignored", async () => {
  const po = id();
  await orders.place(po);
  await orders.decline(po, "no stock");
  const s = await until(po, (x) => x.final);
  assert.equal(s.status, "declined");
  assert.equal(s.note, "no stock");
  assert.equal((await orders.confirm(po, "x"))?.result.status, "declined");
  assert.equal((await orders.cancel(po, "x"))?.result.accepted, false);
  assert.equal((await orders.get(po))?.fulfilmentNumber, undefined);
});

test("buyer cancel while waiting", async () => {
  const po = id();
  await orders.place(po);
  await orders.cancel(po, "found elsewhere");
  const s = await until(po, (x) => x.final);
  assert.equal(s.status, "cancelled");
  assert.equal(s.decidedBy, "buyer");
});

test("48 hour deadline cancels; late confirmation changes nothing", async () => {
  const po = id();
  await orders.place(po);
  await new Promise((r) => setTimeout(r, 1000));
  await orders.expireNow(po);
  const s = await until(po, (x) => x.final);
  assert.equal(s.status, "cancelled");
  assert.equal(s.decidedBy, "timeout");
  assert.equal((await orders.confirm(po, "late"))?.result.accepted, false);
  assert.equal((await orders.get(po))?.status, "cancelled");
});

test("unknown purchase order", async () => {
  assert.equal(await orders.get(id()), undefined);
  assert.equal(await orders.confirm(id(), ""), undefined);
});
