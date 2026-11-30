// End-to-end check against a real Dex Server: a burst of 50 readings (some resent), progress, quiet afterwards.
import { startApplication } from "./app.js";
const app = await startApplication(process.env.DEX_FLOW_SERVICE_ADDRESS!, process.env.DEX_TEST_SERVICES_URL!);
const { controller } = app;
const id = `M-${Date.now()}`;
const reads = Array.from({ length: 50 }, (_, i) => ({ meterId: id, sequence: i + 1, volumeLiters: 1.5 }));
const outcomes = await Promise.all([...reads, ...reads.slice(0, 10)].map((r) => controller.submitReading(r)));
console.log("outcomes", new Set(outcomes));
for (let i = 0; i < 60; i++) {
  const p = await controller.getProgress(id);
  console.log(JSON.stringify(p));
  if (p && p.handled >= 50 && p.waiting === 0) break;
  await new Promise((r) => setTimeout(r, 500));
}
await new Promise((r) => setTimeout(r, 1500));
console.log("final", await controller.getProgress(id));
await controller.submitReading({ meterId: id, sequence: 51, volumeLiters: 2 });
await new Promise((r) => setTimeout(r, 1500));
console.log("after new burst", await controller.getProgress(id));
await app.stop();
