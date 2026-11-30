import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { BudgetRevisionRoundFlow, type Adjustment } from "./budget-revision-round-flow.js";
import { BudgetRoundController } from "./controller.js";
import { createFakeServices } from "./fake-services.js";

// Needs a Dex Server: run `dexcli dev` first.
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

const demoAdjustments: Adjustment[] = [
  { department: "Sales", amountCents: 250_000 },
  { department: "Engineering", amountCents: -120_000, flags: { obsolete: true } },
  { department: "Operations", amountCents: 80_000, flags: { failOpenDraft: true } },
  { department: "Marketing", amountCents: -40_000, flags: { failSave: true } },
  { department: "Legal", amountCents: 10_000, flags: { rejectCheck: true } },
  { department: "Support", amountCents: 30_000 },
];

const flow = new BudgetRevisionRoundFlow(createFakeServices());
const registry = new Registry([flow]);
const cacheDirectory = await mkdtemp(join(tmpdir(), "budget-round-"));
const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
const client = new Client(registry, blobCache, { serverAddress });
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  const controller = new BudgetRoundController(client, flow);
  const roundId = `budget-round-${randomUUID()}`;
  await controller.startRound(roundId, demoAdjustments);
  console.log("state after start:", (await controller.getRoundState(roundId)).status);
  const report = await controller.waitForReport(roundId, 120_000);
  console.log(report ? report.text : "round still open");
  console.log("final state:", (await controller.getRoundState(roundId)).status);
} finally {
  await worker.close();
  await client.close();
  blobCache.close();
  await rm(cacheDirectory, { recursive: true, force: true });
}
