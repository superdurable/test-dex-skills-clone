import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApplication } from "./app.js";

const app = await startApplication({
  serverAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801",
  blobCacheDirectory: await mkdtemp(join(tmpdir(), "transfer-cache-")),
});
try {
  const request = { transferId: `demo-${process.pid}`, productId: "sku-1", sourceWarehouseId: "wh-a",
    destinationWarehouseId: "wh-b", quantity: 5, note: "restock" };
  console.log(await app.controller.startTransfer(request));
  console.log(await app.controller.getTransferStatus(request.transferId));
  console.log(await app.controller.waitForOutcome(request.transferId, 30_000));
} finally {
  await app.stop();
}
