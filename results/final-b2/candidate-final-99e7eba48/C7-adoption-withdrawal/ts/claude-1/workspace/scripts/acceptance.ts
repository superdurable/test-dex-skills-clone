// Real-server acceptance run: node --import tsx? No: compiled with tsc, see package.json "acceptance".
import { startAdoptionApplication } from "../src/bootstrap.js";

const app = await startAdoptionApplication({ serverAddress: process.env.DEX_SERVER_ADDRESS ?? "localhost:8801", blobCacheDirectory: ".blob-cache-test" });
const c = app.controller;
const run = `t${process.argv[2] ?? "0"}`;
const person = { name: "Ada", email: "ada@example.org" };
const animal = { animalId: "a1", name: "Rex" };
const wait = async (n: string, want: string) => {
  for (let i = 0; i < 60; i++) {
    const s = await c.getState(n);
    if (s?.status === want) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${n} never reached ${want}: ${JSON.stringify(await c.getState(n))}`);
};
const out: Record<string, unknown> = {};

// 1 approve
let n = `${run}-ok`;
await c.startApplication({ applicationNumber: n, applicant: person, animal });
await wait(n, "awaiting_decision");
out.withdrawAfterNothing = undefined;
out.decide = await c.decide(n, { decision: "approve", counselor: "Sam" });
out.late = await c.withdraw(n);
out.approved = await c.getState(n);

// 2 failed visit declines
n = `${run}-fail`;
await c.startApplication({ applicationNumber: n, applicant: person, animal });
out.failed = await wait(n, "declined");

// 3 withdraw while visit is running
n = `${run}-slow`;
await c.startApplication({ applicationNumber: n, applicant: person, animal });
await wait(n, "visit_pending");
out.withdraw = await c.withdraw(n, "changed mind");
for (let i = 0; i < 40 && !(await c.getState(n))?.stoppedVisitNumber; i++) await new Promise((r) => setTimeout(r, 250));
out.withdrawn = await c.getState(n);
out.visitAfter = await app.client.describeFlow(`visit-${n}`);

// 4 withdraw while awaiting decision
n = `${run}-wd`;
await c.startApplication({ applicationNumber: n, applicant: person, animal });
await wait(n, "awaiting_decision");
out.wd = await c.withdraw(n);
out.wdDecision = await c.decide(n, { decision: "approve", counselor: "Sam" });
out.wdState = await c.getState(n);

console.log(JSON.stringify(out, null, 1));
await app.stop();
process.exit(0);
