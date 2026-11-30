import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BudgetRevisionRoundFlow } from "./budget-revision-round-flow.js";
import { RoundController } from "./controller.js";
import { fakeApprovalService, fakeSpreadsheetService, type Adjustment } from "./services.js";

export async function startApplication(serverAddress: string) {
  const flow = new BudgetRevisionRoundFlow(fakeApprovalService, fakeSpreadsheetService);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "budget-round-")), maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  return {
    controller: new RoundController(client, flow),
    async stop(): Promise<void> {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}

// Demo: `npm start` runs one round against the Dex Server named by DEX_FLOW_SERVICE_ADDRESS.
if (import.meta.url === `file://${process.argv[1]}`) {
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const demo: Adjustment[] = [
    { department: "Facilities", amountCents: -250_000 },
    { department: "Marketing", amountCents: 120_000, failOpenDraft: true },
    { department: "Operations", amountCents: 80_000, obsolete: true },
    { department: "Research", amountCents: 500_000, failSave: true },
    { department: "Sales", amountCents: 300_000 },
  ];
  const app = await startApplication(serverAddress);
  try {
    const roundId = await app.controller.startRound(`budget-round-demo-${process.argv[2] ?? "1"}`, demo);
    await app.controller.waitForRound(roundId, 600_000);
    console.log((await app.controller.getRoundState(roundId)).report);
  } finally {
    await app.stop();
  }
}
