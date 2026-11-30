import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSurveyApplication } from "./app.js";
import { SurveyController } from "./controller.js";

// Demo: DEX_FLOW_SERVICE_ADDRESS=<address printed by `dexcli dev>` node dist/main.js [runId]
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const run = process.argv[2] ?? "r1";

const app = await startSurveyApplication({
  serverAddress,
  blobCacheDirectory: await mkdtemp(join(tmpdir(), "survey-cache-")),
});
const controller = new SurveyController(app.client, app.studyFlow, app.fieldworkFlow);
try {
  await controller.startStudy({ studyNumber: `F-${run}`, questionnaire: "Q-brand", kind: "full", panels: ["north", "south", "failing-east"] });
  console.log("full report", JSON.stringify(await controller.waitForStudyReport(`F-${run}`, 60_000), null, 2));

  await controller.startStudy({ studyNumber: `Q-${run}`, questionnaire: "Q-brand", kind: "quick", panels: ["north", "pending-a", "pending-b", "south"] });
  console.log("quick report", JSON.stringify(await controller.waitForStudyReport(`Q-${run}`, 60_000), null, 2));
  console.log("read later", await controller.getStudyStatus(`Q-${run}`), await controller.getStudyReport(`Q-${run}`) !== undefined);
  console.log("fieldwork", await controller.getFieldwork(`Q-${run}-FW2`));

  await controller.startFieldworkDirectly(`direct-${run}`, "north");
  await controller.stopFieldwork(`direct-${run}`, "demo").catch(() => undefined);
  console.log("direct", await controller.getFieldwork(`direct-${run}`));
  await controller.retryFieldwork(`direct-${run}`, "north", 1);
  console.log("retried", await controller.getFieldwork(`direct-${run}`));
} finally {
  await app.stop();
}
