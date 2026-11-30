import { Client, FlowAlreadyStartedError, IdReusePolicy, InitialAttribute, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WarehouseTransferFlow, detailAttr, statusAttr, stageAttr } from "./flow.js";
import type { Transfer } from "./warehouse.js";

export async function startApp(serverAddress: string) {
  const flow = new WarehouseTransferFlow();
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "wh-transfer-")), maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (e) { await worker.close(); blobCache.close(); throw e; }
  const client = new Client(registry, blobCache, { serverAddress });

  return {
    async startTransfer(t: Transfer): Promise<string> {
      // Flow ID = transfer id; Request ID derived from it so a repeated submit attaches to the same run.
      try {
        return await client.startFlow(flow, t.transferId, t, {
          requestId: `start:${t.transferId}`,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.DISALLOW,
          attributes: [InitialAttribute.of(statusAttr, "in_progress"), InitialAttribute.of(detailAttr, "checking stock")],
        });
      } catch (e) {
        if (e instanceof FlowAlreadyStartedError) throw e;
        throw e;
      }
    },
    async getStatus(transferId: string) {
      const [status, detail, stage] = await client.getAttributes(transferId, statusAttr, detailAttr, stageAttr);
      return { transferId, status: status ?? "unknown", detail: detail ?? "", stagesAttempted: Number(stage ?? 0n) };
    },
    async stop() { await worker.close(); await client.close(); blobCache.close(); },
  };
}
