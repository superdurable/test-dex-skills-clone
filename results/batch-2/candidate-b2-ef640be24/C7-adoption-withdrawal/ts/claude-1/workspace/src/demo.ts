import { startAdoptionApp } from "./app.js";
import type { AdoptionController, ApplicationState } from "./controller.js";
import { setTimeout as sleep } from "node:timers/promises";

// Application numbers choose the fake visit service's fixed result: "-slow" never finishes, "-fail" fails, else passes.
const run = Date.now().toString(36);
const id = (suffix: string) => `A${run}-${suffix}`;

async function until(controller: AdoptionController, number: string, status: string): Promise<ApplicationState> {
  for (let i = 0; i < 100; i++) {
    const state = await controller.getApplicationState(number);
    if (state?.status === status) return state;
    await sleep(100);
  }
  throw new Error(`${number} never reached ${status}`);
}

const app = await startAdoptionApp(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
const c = app.controller;
try {
  // 1. Pass, then approve; a later withdrawal changes nothing.
  const a = id("ok");
  await c.submitApplication({ applicationNumber: a, applicant: "Ada", animal: "Rex" });
  await until(c, a, "awaiting-counselor");
  console.log("approve:", await c.approveApplication(a, "Sam"));
  console.log("withdraw after decision:", await c.withdrawApplication(a));
  console.log(await c.getApplicationState(a));

  // 2. Failed visit declines.
  const b = id("fail");
  await c.submitApplication({ applicationNumber: b, applicant: "Bo", animal: "Tilly" });
  console.log((await until(c, b, "declined")));

  // 3. Withdrawal during a running visit stops it.
  const d = id("slow");
  await c.submitApplication({ applicationNumber: d, applicant: "Cy", animal: "Milo" });
  await until(c, d, "visit-in-progress");
  console.log("withdraw:", await c.withdrawApplication(d));
  const withdrawn = await c.getApplicationState(d);
  for (let i = 0; i < 50 && withdrawn && !(await c.getApplicationState(d))?.stoppedVisitNumber; i++) await sleep(100);
  console.log(await c.getApplicationState(d), await c.getHomeVisitState(c.visitNumberFor(d)));

  // 4. Withdrawal wins over a counselor decision; decision after withdrawal is rejected.
  const e = id("ok2");
  await c.submitApplication({ applicationNumber: e, applicant: "Di", animal: "Luna" });
  await until(c, e, "awaiting-counselor");
  console.log("withdraw:", await c.withdrawApplication(e), "then approve:", await c.approveApplication(e, "Sam"));
  console.log(await c.getApplicationState(e));

  // 5. A partner shelter starts a visit directly; the visit team stops it.
  const visit = `partner-${run}-slow`;
  console.log("partner start:", await c.startHomeVisit({ visitNumber: visit }));
  console.log(await c.getHomeVisitState(visit), "stop:", await c.stopHomeVisit(visit));
} finally {
  await app.stop();
}
