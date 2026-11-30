import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDexApplication } from "./application.js";
import { VisaApplicationController } from "./controller.js";

const app = await startDexApplication({
  serverAddress: process.env.DEX_SERVER ?? "127.0.0.1:8801",
  blobCacheDirectory: mkdtempSync(join(tmpdir(), "visa-blob-")),
});
try {
  const controller = new VisaApplicationController(app.client, app.flow);
  const applicationNumber = `demo-${process.pid}`;
  await controller.startApplication({
    applicationNumber,
    traveler: { name: "Ada Traveler", passportNumber: "X1234567", email: "ada@example.com" },
    documents: [{ type: "passport-scan", reference: "doc-1" }],
  });
  for await (const change of controller.watchCheckStatus(applicationNumber)) {
    console.log("check status:", change);
  }
  console.log("pickup accepted:", await controller.choosePickupSlot(applicationNumber, "2026-12-01T10:00"));
  console.log("closed:", await controller.waitForClosure(applicationNumber, 30_000));
  console.log("state:", await controller.getApplication(applicationNumber));
} finally {
  await app.stop();
}
