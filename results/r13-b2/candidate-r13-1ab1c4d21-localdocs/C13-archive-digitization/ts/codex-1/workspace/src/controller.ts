import { setTimeout as delay } from "node:timers/promises";
import {
  Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy,
  InitialAttribute, RpcLockConflictError,
} from "@superdurable/dex";
import {
  collection, colorProgress, initialProgress, ocrProgress, stopRequested,
  type DigitizationFlow, type Progress,
} from "./digitization.js";
import { dexRuntime } from "./runtime.js";
import { digitizationId } from "./services.js";

function report(track: Progress) {
  return {
    boxesDone: track.boxesDone,
    status: track.status,
    stoppedEarly: track.status === "stopped",
    inFlightBox: track.status === "processing" ? track.boxesDone + 1 : null,
    ...(track.error ? { error: track.error } : {}),
  };
}

async function status(client: Client, flowId: string) {
  const [details, stop, ocr, color] = await client.getAttributes(
    flowId, collection, stopRequested, ocrProgress, colorProgress,
  );
  if (!details || !ocr || !color) throw new Error(`No digitization found for ${flowId}`);
  const terminal = [ocr, color].every((track) => (
    track.status === "finished" || track.status === "stopped" || track.status === "failed"
  ));
  return {
    ...details,
    flowId,
    status: terminal ? "ended" : "running",
    stopRequested: stop ?? false,
    ocr: report(ocr),
    colorCorrection: report(color),
  };
}

async function requestStop(client: Client, flow: DigitizationFlow, flowId: string) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      await client.invokeRPC(flow.requestStop, flowId);
      break;
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) break;
      if (!(error instanceof RpcLockConflictError) || Date.now() >= deadline) throw error;
      await delay(50);
    }
  }
  return status(client, flowId);
}

async function main(args: string[]): Promise<void> {
  const [action, collectionId, count] = args;
  const start = action === "start";
  if ((action !== "start" && action !== "stop" && action !== "status")
      || !collectionId?.trim() || args.length !== (start ? 3 : 2)) {
    throw new Error("Usage: control start COLLECTION_ID BOX_COUNT | control (stop|status) COLLECTION_ID");
  }
  const boxCount = Number(count);
  if (start && (!/^\d+$/.test(count) || !Number.isInteger(boxCount) || boxCount < 0 || boxCount > 2_000)) {
    throw new Error("BOX_COUNT must be an integer from 0 through 2000");
  }

  const { flow, registry, cache, serverAddress } = dexRuntime("controller");
  const client = new Client(registry, cache, { serverAddress });
  const flowId = digitizationId(collectionId);
  try {
    if (start) {
      const runId = await client.startFlow(flow, flowId, undefined, {
        requestId: `start-${boxCount}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        configOverride: { stepDurability: "sync" },
        attributes: [
          InitialAttribute.of(collection, { collectionId, boxCount }),
          InitialAttribute.of(ocrProgress, initialProgress),
          InitialAttribute.of(colorProgress, initialProgress),
        ],
      });
      console.log(JSON.stringify({ collectionId, flowId, runId }, null, 2));
    } else {
      const result = action === "stop" ? await requestStop(client, flow, flowId) : await status(client, flowId);
      console.log(JSON.stringify(result, null, 2));
    }
  } finally {
    await client.close();
    cache.close();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
