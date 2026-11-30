import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApplication } from "./app.ts";

const app = await startApplication({
  serverAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801",
  blobCacheDirectory: await mkdtemp(join(tmpdir(), "transfer-cache-")),
});
try {
  const transferId = `transfer-${process.argv[2] ?? "demo-1"}`;
  console.log(await app.controller.requestTransfer({
    transferId, productId: "sku-1", sourceWarehouseId: "wh-a", destinationWarehouseId: "wh-b", quantity: 5, note: "restock",
  }));
  for (let i = 0; i < 20; i++) {
    const state = await app.controller.getTransferState(transferId);
    console.log(state);
    if (state.status !== "in-progress") break;
    await new Promise((r) => setTimeout(r, 500));
  }
} finally {
  await app.stop();
}
