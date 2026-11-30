import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDexApplication } from "./application.js";
import { MarkingController } from "./controller.js";
import { fixedScoringService } from "./services.js";

/** Starts the application against a running Dex Server and exercises every action once. */
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const app = await startDexApplication({
  serverAddress,
  blobCacheDirectory: await mkdtemp(join(tmpdir(), "marking-cache-")),
  scoring: fixedScoringService,
});
const controller = new MarkingController(app);
try {
  const session = `demo-${process.argv[2] ?? "1"}`;
  console.log("start", await controller.startSession(session, ["sheet-1", "sheet-2"]));
  console.log("submit", await controller.submitSheet(session, "sheet-3"));
  console.log("counts", await controller.getSessionCounts(session));
  await new Promise((resolve) => setTimeout(resolve, 3000));
  console.log("counts", await controller.getSessionCounts(session));
  console.log("grading", await controller.getGrading(`grading-session-${session}-1`));
  console.log("regrade", await controller.regradeSheet(`grading-session-${session}-1`, "r1"));
  console.log("late sheet", await controller.submitSheet(session, "sheet-4"));
} finally {
  await app.stop();
}
