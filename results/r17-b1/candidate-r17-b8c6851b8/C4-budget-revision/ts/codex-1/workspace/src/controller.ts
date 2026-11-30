import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  Client, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute, LongPollTimeoutError,
} from "@superdurable/dex";
import { createDexRuntime, serverAddress } from "./dex.js";
import { departmentProgress, roundInput, roundReport, roundReportCodec } from "./flow.js";
import { parseAdjustments } from "./model.js";

const flowId = "regional-budget-revision";
const usage = "Usage: round start <adjustments.json|-> [request-id] | round <status|wait|report> [run-id]";

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function readInput(path: string): Promise<string> {
  if (path !== "-") return readFile(path, "utf8");
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

async function main(args: string[]): Promise<void> {
  const [command, target, suppliedRequestId] = args;
  if (command === "--help" || command === "-h") {
    console.log(usage);
    return;
  }
  if (command === "start" ? !target || args.length > 3
    : !["status", "wait", "report"].includes(command ?? "") || args.length > 2) {
    throw new Error(usage);
  }

  const runtime = createDexRuntime();
  const client = new Client(runtime.registry, runtime.cache, { serverAddress });
  try {
    if (command === "start" && target) {
      const input = { adjustments: parseAdjustments(JSON.parse(await readInput(target))) };
      const requestId = suppliedRequestId ?? randomUUID();
      const runId = await client.startFlow(runtime.flow, flowId, input, {
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        requestId,
        ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(roundInput, input)],
      });
      print({ flowId, runId, requestId });
      return;
    }

    const info = await client.describeFlow(flowId, target);
    if (command === "wait") {
      for (;;) {
        try {
          const result = await client.waitForFlow(flowId, 30_000, info.runId);
          if (result.status !== "completed") {
            throw new Error(`Round ${info.runId} ended with status ${result.status}.`);
          }
          print(result.singleOutput(roundReportCodec));
          return;
        } catch (error) {
          if (!(error instanceof LongPollTimeoutError)) throw error;
        }
      }
    }

    const [input, report] = await client.getFlowRunAttributes(flowId, info.runId, roundInput, roundReport);
    if (command === "report") {
      if (!report) throw new Error(`No report is available for round ${info.runId} (status: ${info.status}).`);
      print(report);
      return;
    }

    if (!input) throw new Error(`Round ${info.runId} has no recorded input.`);
    const [, latestReport, ...progress] = await client.getFlowRunAttributes(
      flowId, info.runId, roundInput, roundReport,
      ...input.adjustments.map((_adjustment, index) => departmentProgress.instance(String(index))),
    );
    print({
      ...info,
      departments: input.adjustments.map((adjustment, index) => progress[index] ?? {
        ...adjustment,
        outcome: "checking_approval",
        appliedStartedAt: null,
        appliedFinishedAt: null,
      }),
      reportAvailable: latestReport !== undefined,
    });
  } finally {
    try {
      await client.close();
    } finally {
      runtime.closeCache();
    }
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof FlowAlreadyStartedError) {
    console.error("The shared sheet already has an active round. Use status to inspect it.");
  } else if (error instanceof FlowNotFoundError) {
    console.error("No matching retained round was found.");
  } else {
    console.error(error instanceof Error ? error.message : error);
  }
  process.exitCode = 1;
});
