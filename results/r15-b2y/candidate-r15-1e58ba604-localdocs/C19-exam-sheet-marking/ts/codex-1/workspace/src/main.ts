import { mkdir } from "node:fs/promises";
import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { GradingJobFlow } from "./grading-job.js";
import { MarkingSessionFlow, startRegradeDispatcher } from "./marking-session.js";
import { ScoringService } from "./scoring.js";

const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const scoring = new ScoringService(servicesUrl);
const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);
if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid PORT");

let client: Client;
const gradingFlow = new GradingJobFlow(scoring, {
  async notify(id, notice) {
    try {
      await client.invokeRPCWithOptions(sessionFlow.reportGrade, id, notice, { requestId: `notice-${notice.attemptId}` });
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return;
      // The dispatcher independently reconciles the recorded outcome.
      console.error("Could not notify dispatcher", id, error);
    }
  },
});
const sessionFlow: MarkingSessionFlow = new MarkingSessionFlow(() => client, gradingFlow, {
  save: archive => startRegradeDispatcher(client, sessionFlow, archive),
});
const registry = new Registry([sessionFlow, gradingFlow]);
const directory = process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache";
await mkdir(directory, { recursive: true });
const cache = openBlobCache({ directory, maxBytes: 128 * 1024 * 1024 });

client = new Client(registry, cache, { serverAddress });
const worker = new Worker(registry, cache, {
  serverAddress,
  pull: { minOpenSlots: 16, maxConcurrentTasks: 64, reservedRpcTasks: 4, stopOnPermanentStreamRejection: true },
});
const controller = createController(client, sessionFlow);

async function closeDex() {
  await worker.close();
  await client.close();
  cache.close();
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  await new Promise<void>((resolve, reject) => {
    controller.once("error", reject);
    controller.listen(port, "127.0.0.1", () => {
      controller.removeListener("error", reject);
      resolve();
    });
  });
} catch (error) {
  await closeDex();
  throw error;
}

const address = controller.address();
console.log(`Marking controller listening on http://127.0.0.1:${typeof address === "object" ? address?.port : port}`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await new Promise<void>(resolve => controller.close(() => resolve()));
  await closeDex();
}
function onSignal() {
  stop().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
process.on("SIGTERM", onSignal);
process.on("SIGINT", onSignal);
