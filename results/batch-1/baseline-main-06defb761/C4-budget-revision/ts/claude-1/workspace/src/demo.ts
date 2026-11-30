// Runs one round against a local Dex Server: DEX_FLOW_SERVICE_ADDRESS (default 127.0.0.1:8801).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { startDexApplication } from "./app.js";
import { BudgetRoundController } from "./controller.js";

const dir = await mkdtemp(join(tmpdir(), "budget-"));
const app = await startDexApplication({ serverAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801", blobCacheDirectory: dir });
try {
  const controller = new BudgetRoundController(app);
  const roundId = `2026Q4-${randomUUID().slice(0, 8)}`;
  await controller.startRound(roundId, [
    { departmentId: "north", amountCents: 5_000 },
    { departmentId: "south", amountCents: -2_000, flags: { failOpenDraft: true } },
    { departmentId: "east", amountCents: 700, flags: { obsolete: true } },
    { departmentId: "west", amountCents: 900, flags: { failSave: true } },
    { departmentId: "central", amountCents: 100 },
  ]);
  console.log((await controller.waitForReport(roundId, 60_000)).text);
  console.log("state readable after close:", (await controller.getRoundState(roundId))?.state.outcomes.length);
} finally {
  await app.stop();
  await rm(dir, { recursive: true, force: true });
}
