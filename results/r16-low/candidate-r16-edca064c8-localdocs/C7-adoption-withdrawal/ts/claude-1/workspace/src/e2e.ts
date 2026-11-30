// Manual end-to-end check against a running Dex Server and the provided services:
//   DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 node dist/e2e.js
import { randomUUID } from "node:crypto";
import { startApplication } from "./app.js";

const base = process.env.DEX_TEST_SERVICES_URL!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(500);
  }
}
async function fault(mode: string) {
  await fetch(`${base}/_control/faults`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ service: "visits", endpoint: "book_visit", mode, count: 1 }) });
}
async function svc(visit: string) { return (await (await fetch(`${base}/visits/home-visits/${visit}`)).json()) as any; }

const { controller: c, stop } = await startApplication(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
const id = () => `app-${randomUUID().slice(0, 8)}`;
try {
  // 1. pass -> approve
  let n = id();
  await c.startApplication({ applicationNumber: n, applicant: "Ann", animal: "Rex" });
  const s1 = await until("awaiting_decision", async () => { const s = await c.getApplication(n); return s?.status === "awaiting_decision" ? s : undefined; });
  console.log("1 visit passed:", s1);
  console.log("1 decide:", await c.decide(n, "approve"));
  console.log("1 final:", await until("approved", async () => { const s = await c.getApplication(n); return s?.status === "approved" ? s : undefined; }));
  console.log("1 withdraw after decision:", await c.withdraw(n));

  // 2. failed visit -> declined
  n = id();
  await fault("visit_fails");
  await c.startApplication({ applicationNumber: n, applicant: "Bob", animal: "Tom" });
  console.log("2 final:", await until("declined", async () => { const s = await c.getApplication(n); return s?.status === "declined" ? s : undefined; }));

  // 3. withdraw during the visit
  n = id();
  await c.startApplication({ applicationNumber: n, applicant: "Cy", animal: "Fido" });
  console.log("3 withdraw:", await c.withdraw(n));
  const s3 = await until("stopped visit", async () => { const s = await c.getApplication(n); return s?.stoppedVisitNumber ? s : undefined; });
  console.log("3 state:", s3);
  await until("visit cancelled", async () => (await c.getVisit(s3.visitNumber))?.outcome === "cancelled" && true);
  console.log("3 visit:", await c.getVisit(s3.visitNumber), await svc(s3.visitNumber));
  console.log("3 decide after withdraw:", await c.decide(n, "approve"));

  // 4. withdraw while awaiting decision
  n = id();
  await c.startApplication({ applicationNumber: n, applicant: "Di", animal: "Kit" });
  await until("awaiting_decision", async () => (await c.getApplication(n))?.status === "awaiting_decision");
  console.log("4 withdraw:", await c.withdraw(n), await c.getApplication(n));

  // 5. visit team: direct start, stop
  const v = `visit-direct-${randomUUID().slice(0, 6)}`;
  console.log("5 start:", await c.startVisit(v, { applicant: "Partner" }));
  console.log("5 stop:", await c.stopVisit(v));
  await until("visit cancelled", async () => (await c.getVisit(v))?.outcome === "cancelled" && true);
  console.log("5 visit:", await c.getVisit(v), await svc(v));
  console.log("done");
} finally {
  await stop();
}
