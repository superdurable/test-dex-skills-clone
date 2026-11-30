// Real-server verification against `dexcli dev`. Services are counting fakes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, StepExecutionId, TimerId, Worker, openBlobCache } from "@superdurable/dex";
import { DigitizationController } from "./controller.js";
import { DigitizationFlow } from "./digitization-flow.js";
import type { BoxService, BoxServices } from "./services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

function countingServices(gate?: Promise<void>) {
  const calls: string[] = [];
  const make = (kind: string): BoxService => ({
    async processBox(flowId, box) {
      calls.push(`${flowId}:${kind}:${box}`);
      if (gate) await gate;
      return { pages: 1 };
    },
  });
  const services: BoxServices = { ocr: make("ocr"), color: make("color") };
  return { calls, services };
}

async function until(check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = ms / 200;
  for (let i = 0; i < end; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out: ${what}`);
}

// Skips every pending 1-minute pause through a second client (keeps the real business duration).
async function skipPauses(collectionId: string, stop: () => boolean) {
  const registry = new Registry([new DigitizationFlow(countingServices().services)]);
  const dir = await mkdtemp(join(tmpdir(), "dex-skip-"));
  const cache = openBlobCache({ directory: dir, maxBytes: 16 << 20 });
  const client = new Client(registry, cache, { serverAddress });
  try {
    while (!stop()) {
      for (const kind of ["ocr", "color"]) {
        for (let n = 1; n <= 4; n++) {
          // Execution numbers count per Step type, so both kinds interleave.
          for (let execution = 1; execution <= 12; execution++) {
            try {
              await client.skipTimer(`digitization-${collectionId}`, StepExecutionId.of("PauseBetweenBoxes", execution), TimerId.byConditionId(`pause-${kind}-${n}`));
            } catch { /* that Timer is not pending */ }
          }
        }
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  } finally {
    await client.close();
    cache.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function withController(services: BoxServices, run: (c: DigitizationController) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "dex-ctl-"));
  const controller = await DigitizationController.create(serverAddress, dir, services);
  try {
    await run(controller);
  } finally {
    await controller.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// 1. Full run, plus a repeated start that must not reprocess anything.
{
  const id = `full-${randomUUID()}`;
  const { calls: allCalls, services } = countingServices();
  const calls = { get length() { return allCalls.filter((c) => c.includes(id)).length; }, sort: () => allCalls.filter((c) => c.includes(id)).sort() };
  await withController(services, async (c) => {
    await c.startDigitization(id, 3);
    let done = false;
    const skipper = skipPauses(id, () => done);
    await c.waitUntilFinished(id, 60_000);
    done = true;
    await skipper;
    const state = await c.getState(id);
    assert.deepEqual([state.ocr.boxesDone, state.color.boxesDone, state.finished], [3, 3, true]);
    assert.equal(state.ocr.status, "completed");
    assert.equal(state.ocr.stoppedEarly, false);
    await c.startDigitization(id, 3); // restart / duplicate start
    assert.equal(calls.length, 6, "no box processed twice");
    assert.equal(await c.stopDigitization(id), false, "stop after the end is a no-op");
  });
  console.log("ok: full run", calls.sort().join(","));
}

// 2. Stop while boxes are in progress: finish the current box, start no other.
{
  const id = `stop-${randomUUID()}`;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { calls: allCalls, services } = countingServices(gate);
  const calls = { get length() { return allCalls.filter((c) => c.includes(id)).length; } };
  await withController(services, async (c) => {
    await c.startDigitization(id, 5);
    await until(async () => calls.length === 2, "both kinds on box 0");
    assert.equal(await c.stopDigitization(id), true);
    release();
    await c.waitUntilFinished(id, 30_000);
    const state = await c.getState(id);
    assert.deepEqual([state.ocr.boxesDone, state.color.boxesDone], [1, 1]);
    assert.deepEqual([state.ocr.stoppedEarly, state.color.stoppedEarly, state.finished], [true, true, true]);
    assert.equal(calls.length, 2);
  });
  console.log("ok: stop");
}
console.log("all verified");
