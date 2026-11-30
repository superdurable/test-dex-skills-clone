import { randomUUID } from "node:crypto";
import { ParkingSyncController } from "./controller.js";
import { createRejectingLedgerService } from "./services.js";

// End-to-end run against a local Dex Server (dexcli dev). Exports 2 and 4 are rejected by the ledger.
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const ledger = createRejectingLedgerService([":export-2", ":export-4"]);
const controller = await ParkingSyncController.create({ serverAddress, ledger: ledger.service });
const id = `parking-sync-${randomUUID()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const show = async (label: string) => {
  const s = await controller.getStatus(id);
  console.log(label, JSON.stringify({ done: s?.doneExports, scheduled: s?.scheduledExports, failed: s?.failedExports.map((f) => `${f.exportNumber}:${f.reason}`) }));
};
try {
  await controller.startAgreement(id, 4);
  await sleep(1000);
  console.log("export now #1", await controller.exportNow(id));
  console.log("export now #2", await controller.exportNow(id));
  console.log("skip next #3", await controller.skipNextExport(id));
  console.log("export now #4", await controller.exportNow(id));
  console.log("extra command", await controller.exportNow(id));
  for (let i = 0; i < 60; i++) {
    const s = await controller.getStatus(id);
    if (s && s.failedExports.length === 2) break;
    await sleep(1000);
  }
  await show("after failures");
  ledger.heal();
  console.log("retry 2", await controller.retryFailedExport(id, 2));
  console.log("retry 2 again", await controller.retryFailedExport(id, 2));
  console.log("skip 4", await controller.skipFailedExport(id, 4));
  console.log("end:", await controller.waitForEnd(id, 60_000));
  await show("final");
  console.log("booked references", ledger.acceptedReferences());
} finally {
  await controller.stop();
}
