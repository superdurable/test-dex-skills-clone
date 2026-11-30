import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startVisaApplication } from "./app.js";
import { VisaController } from "./controller.js";

// Demo: start an application, watch the check live, pick a slot. Uses the fixed-result services.
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const app = await startVisaApplication({ serverAddress, blobCacheDirectory: await mkdtemp(join(tmpdir(), "visa-")) });
const controller = new VisaController(app.client, app.visaFlow);
const applicationNumber = `DEMO-${process.argv[2] ?? "1"}`;
await controller.startApplication({
  applicationNumber,
  traveler: { name: "Ada Traveler", email: "ada@example.com" },
  documents: [{ name: "passport", uri: "doc://passport" }],
});
for await (const status of controller.watchSecurityCheck(applicationNumber)) console.log("check status:", status);
console.log("slot accepted:", await controller.choosePickupSlot(applicationNumber, "2026-12-01 10:00"));
console.log("outcome:", await controller.waitForOutcome(applicationNumber, 30_000));
console.log(await controller.getState(applicationNumber));
await app.stop();
