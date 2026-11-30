import { startApplication } from "../src/controller.js";
import type { PanelService } from "../src/services.js";

// Quick study: panels with "-slow" never finish until stopped; others return at once.
const panels: PanelService = {
  async collectResponseCount(panelId, _n, signal) {
    if (panelId.endsWith("-bad")) throw new Error("panel rejected");
    if (panelId.endsWith("-slow")) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("aborted");
    }
    return 120;
  },
};
const app = await startApplication("127.0.0.1:8801", "/tmp/study-blobs", panels);
const c = app.controller;
const wait = async (n: string) => { for (let i = 0; i < 60; i++) { const s = await c.getStudy(n); if (s.status === "closed" || s.status === "rejected") return s; await new Promise(r => setTimeout(r, 500)); } throw new Error("timeout " + n); };
const run = Date.now().toString(36);
await c.startStudy({ studyNumber: `F${run}`, questionnaire: "q1", kind: "full", panels: ["a", "b", "c-bad"] });
console.log(JSON.stringify((await wait(`F${run}`)).report, null, 1));
await c.startStudy({ studyNumber: `Q${run}`, questionnaire: "q1", kind: "quick", panels: ["a", "b", "c", "d-slow", "e-slow"] });
console.log(JSON.stringify((await wait(`Q${run}`)).report, null, 1));
await c.startStudy({ studyNumber: `R${run}`, questionnaire: "q", kind: "full", panels: ["only"] });
console.log((await wait(`R${run}`)).rejection);
await c.startFieldworkDirectly(`D${run}`, "x-slow");
await new Promise(r => setTimeout(r, 1000));
console.log(await c.getFieldwork(`D${run}`), await c.stopFieldwork(`D${run}`, "test"));
await app.stop();
process.exit(0);
