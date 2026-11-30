import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { DigitizationController } from "./controller.js";
import { DigitizationFlow } from "./digitization-flow.js";
import { fixedServices } from "./services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const blobDirectory = process.env.BLOB_CACHE_DIR ?? ".dex-blob-cache";

// Usage: main.js serve | start <collection> <customer> <boxes> | stop <collection> | state <collection>
const [command, ...args] = process.argv.slice(2);

const flow = new DigitizationFlow(fixedServices);
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: blobDirectory, maxBytes: 1 << 30 });

async function serve(): Promise<void> {
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  console.log("Worker registered");
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await worker.close();
  blobCache.close();
}

async function control(): Promise<void> {
  const client = new Client(registry, blobCache, { serverAddress });
  const controller = new DigitizationController(client, flow);
  try {
    const [collection = "", customer = "", boxes = "0"] = args;
    if (command === "start") console.log(await controller.startDigitization(collection, customer, Number(boxes)));
    else if (command === "stop") console.log(await controller.stopDigitization(collection));
    else if (command === "state") console.log(JSON.stringify(await controller.getDigitizationState(collection), null, 2));
    else throw new Error("unknown command");
  } finally {
    await client.close();
    blobCache.close();
  }
}

await (command === "serve" ? serve() : control());
