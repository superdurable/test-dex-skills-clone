// Demo: starts a digitization with fixed-result services, prints the state, stops it.
// Usage: DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 node dist/src/main.js [collectionId] [boxCount]
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DigitizationController } from "./controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const collectionId = process.argv[2] ?? "demo-collection";
const boxCount = Number(process.argv[3] ?? 10);

const cacheDirectory = await mkdtemp(join(tmpdir(), "digitization-cache-"));
const controller = await DigitizationController.create(serverAddress, cacheDirectory);
try {
  await controller.startDigitization(collectionId, boxCount);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  console.log("state:", JSON.stringify(await controller.getState(collectionId)));
  console.log("stop accepted:", await controller.stopDigitization(collectionId));
  await controller.waitUntilFinished(collectionId, 30_000);
  console.log("final:", JSON.stringify(await controller.getState(collectionId)));
} finally {
  await controller.close();
  await rm(cacheDirectory, { recursive: true, force: true });
}
