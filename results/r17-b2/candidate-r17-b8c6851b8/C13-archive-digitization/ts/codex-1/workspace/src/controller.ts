import { createHash } from "node:crypto";
import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  IdReusePolicy, InitialAttribute,
} from "@superdurable/dex";
import {
  ARCHIVE_FLOW_ID, collection, colorProgress, initialProgress,
  ocrProgress, parseCollection, stopRequested, type Collection, type DigitizationFlow,
} from "./digitization.js";
import { openRuntime, serverAddress } from "./runtime.js";

async function start(client: Client, flow: DigitizationFlow, input: Collection, key = "") {
  const requestId = createHash("sha256").update(JSON.stringify([input, key])).digest("hex");
  const options = {
    attributes: [
      InitialAttribute.of(collection, input),
      InitialAttribute.of(ocrProgress, initialProgress),
      InitialAttribute.of(colorProgress, initialProgress),
      InitialAttribute.of(stopRequested, false),
    ],
    configOverride: { stepDurability: "sync" },
    ignoreAlreadyStarted: true,
    requestId,
  } as const;

  let runId: string;
  try {
    runId = await client.startFlow(flow, ARCHIVE_FLOW_ID, { ...input, waitBeforeFirstBox: false }, {
      ...options,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
  } catch (error) {
    if (!(error instanceof FlowAlreadyStartedError)) throw error;
    runId = await client.startFlow(flow, ARCHIVE_FLOW_ID, { ...input, waitBeforeFirstBox: true }, {
      ...options,
      idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
    });
  }
  return { flowId: ARCHIVE_FLOW_ID, runId };
}

async function stop(client: Client, flow: DigitizationFlow, runId: string) {
  try {
    await client.invokeRPCWithOptions(flow.requestStop, ARCHIVE_FLOW_ID, {
      requestId: "archivist-stop",
    }, runId);
    return { runId, stopRequested: true };
  } catch (error) {
    if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) {
      throw error;
    }
    return status(client, runId);
  }
}

async function status(client: Client, runId?: string) {
  const info = await client.describeFlow(ARCHIVE_FLOW_ID, runId);
  const [input, stopped, ocr, colorCorrection] = await client.getFlowRunAttributes(
    ARCHIVE_FLOW_ID, info.runId, collection, stopRequested, ocrProgress, colorProgress,
  );
  if (!input || !ocr || !colorCorrection) throw new Error("Missing digitization state");
  return {
    flowId: info.flowId,
    runId: info.runId,
    status: info.status,
    ...input,
    stopRequested: stopped ?? false,
    ocr: { ...ocr, stoppedEarly: ocr.phase === "stopped" },
    colorCorrection: { ...colorCorrection, stoppedEarly: colorCorrection.phase === "stopped" },
  };
}

async function main([command, ...args]: string[]) {
  if (!((command === "start" && (args.length === 2 || args.length === 3)) ||
        (command === "stop" && args.length === 1) ||
        (command === "status" && args.length <= 1))) {
    throw new Error("Usage: archive start COLLECTION_ID BOX_COUNT [START_KEY] | stop RUN_ID | status [RUN_ID]");
  }

  const runtime = await openRuntime();
  const client = new Client(runtime.registry, runtime.cache, { serverAddress });
  try {
    let result: unknown;
    switch (command) {
      case "start":
        result = await start(client, runtime.flow,
          parseCollection({ collectionId: args[0], boxCount: Number(args[1]) }), args[2]);
        break;
      case "stop":
        result = await stop(client, runtime.flow, args[0]);
        break;
      case "status":
        result = await status(client, args[0]);
        break;
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    try {
      await client.close();
    } finally {
      await runtime.close();
    }
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
