import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDexApplication } from "./application.js";
import { MarkingController } from "./controller.js";

// Minimal runnable demo: start a session, send more sheets, read counts, wait for the end.
// Needs a Dex Server, for example `dexcli dev`; pass its address as DEX_FLOW_SERVICE_ADDRESS.
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const cacheDirectory = await mkdtemp(join(tmpdir(), "marking-"));
const app = await startDexApplication({ serverAddress, blobCacheDirectory: cacheDirectory });
const controller = new MarkingController(app.client, app.sessionFlow);
try {
  const session = `demo-${process.pid}`;
  const sheet = (n: number) => ({ sheetId: `sheet-${n}`, scanRef: `scan://demo/${n}` });
  console.log(await controller.startSession(session, [sheet(1), sheet(2), sheet(3)]));
  console.log(await controller.submitSheet(session, sheet(4)));
  console.log(await controller.getSessionView(session));
  console.log(await controller.waitForSessionEnd(session, 60_000));
  console.log(await controller.getSessionView(session));
  console.log(await controller.submitSheet(session, sheet(5)));
  console.log(await controller.getGrading(`grading-marking-session-${session}-sheet-1`));
} finally {
  await app.stop();
  await rm(cacheDirectory, { recursive: true, force: true });
}
