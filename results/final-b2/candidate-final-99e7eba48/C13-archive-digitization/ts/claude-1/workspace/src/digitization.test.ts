import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { DigitizationController } from "./controller.js";
import { DigitizationFlow } from "./digitization-flow.js";
import { fixedServices } from "./services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

async function withEnvironment(run: (controller: DigitizationController, client: Client) => Promise<void>) {
  const flow = new DigitizationFlow(fixedServices);
  const registry = new Registry([flow]);
  const dir = await mkdtemp(join(tmpdir(), "dex-test-"));
  const blobCache = openBlobCache({ directory: dir, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  const client = new Client(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await run(new DigitizationController(client, flow), client);
  } finally {
    await worker.close();
    await client.close();
    blobCache.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// Keeps the real 1-minute pause; the test skips the durable Timers through the Client.
async function skipPauses(client: Client, collectionId: string, controller: DigitizationController, deadlineMs: number) {
  const flowId = `digitization-${collectionId}`;
  const end = Date.now() + deadlineMs;
  const next = { RecognizeBoxText: 2, CorrectBoxColors: 2 };
  while (Date.now() < end) {
    if ((await controller.waitUntilDigitizationEnded(collectionId, 1000)) === "ended") return;
    for (const stepType of ["RecognizeBoxText", "CorrectBoxColors"] as const) {
      const box = next[stepType] - 1;
      try {
        await client.skipTimer(flowId, { stepType, number: next[stepType] }, { conditionId: `pause-before-box-${box}` });
        next[stepType]++;
      } catch { /* not waiting yet */ }
    }
  }
  throw new Error("digitization did not end in time");
}

test("every box is processed once per kind and the run completes", async () => {
  await withEnvironment(async (controller, client) => {
    const id = randomUUID();
    assert.equal(await controller.startDigitization(id, "customer-1", 3), "started");
    assert.equal(await controller.startDigitization(id, "customer-1", 3), "started"); // idempotent retry
    await skipPauses(client, id, controller, 30_000);
    const state = await controller.getDigitizationState(id);
    assert.deepEqual(state?.ocr, { boxesDone: 3, status: "completed", stoppedEarly: false });
    assert.deepEqual(state?.colorCorrection, { boxesDone: 3, status: "completed", stoppedEarly: false });
  });
});

test("stop ends both kinds after the box in progress", async () => {
  await withEnvironment(async (controller, client) => {
    const id = randomUUID();
    await controller.startDigitization(id, "customer-2", 5);
    for (let i = 0; i < 100; i++) {
      const s = await controller.getDigitizationState(id);
      if (s && s.ocr.boxesDone >= 1 && s.colorCorrection.boxesDone >= 1) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(await controller.stopDigitization(id), "stop-requested");
    await skipPauses(client, id, controller, 30_000);
    const state = await controller.getDigitizationState(id);
    assert.equal(state?.ocr.stoppedEarly, true);
    assert.equal(state?.colorCorrection.stoppedEarly, true);
    assert.ok((state?.ocr.boxesDone ?? 0) < 5);
    assert.equal(await controller.stopDigitization(id), "already-finished");
    assert.equal(await controller.stopDigitization(randomUUID()), "unknown-collection");
  });
});
