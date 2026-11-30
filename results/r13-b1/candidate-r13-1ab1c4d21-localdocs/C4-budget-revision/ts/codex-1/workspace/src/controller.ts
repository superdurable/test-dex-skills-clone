import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  Client, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, LongPollTimeoutError,
} from "@superdurable/dex";
import { roundState } from "./budget-round.js";
import { parseRound, roundStateCodec } from "./model.js";
import { budgetBlobCache, registerBudget, serverAddress } from "./registry.js";
import { BudgetServices } from "./services.js";

const usage = `Usage
  npm run --silent controller -- start <round-id> <adjustments.json>
  npm run --silent controller -- status <round-id>
  npm run --silent controller -- report <round-id> [wait-seconds]`;

async function main(args: readonly string[]): Promise<void> {
  const [command, flowId, argument, ...extra] = args;
  if (!command || command === "--help") {
    console.log(usage);
    return;
  }
  if (!flowId || extra.length || !["start", "status", "report"].includes(command)
      || (command === "start" && !argument) || (command === "status" && argument !== undefined)) {
    throw new Error(usage);
  }
  const waitSeconds = command === "report" ? Number(argument ?? "30") : 0;
  if (command === "report" && (!Number.isSafeInteger(waitSeconds) || waitSeconds < 1 || waitSeconds > 60)) {
    throw new Error("Wait seconds must be an integer from 1 to 60");
  }

  const { flow, registry } = registerBudget(new BudgetServices());
  const cache = budgetBlobCache("controller");
  try {
    const client = new Client(registry, cache, { serverAddress: serverAddress() });
    try {
      if (command === "start") {
        const input = parseRound(JSON.parse(await readFile(argument!, "utf8")));
        const requestId = createHash("sha256").update(JSON.stringify(input)).digest("hex");
        const runId = await client.startFlow(flow, flowId, input, {
          idReusePolicy: IdReusePolicy.DISALLOW,
          requestId,
          ignoreAlreadyStarted: true,
        });
        console.log(JSON.stringify({ flowId, runId }, null, 2));
        return;
      }

      const info = await client.describeFlow(flowId);
      if (info.flowType !== flow.getFlowType()) throw new Error(`Flow ${flowId} is not a budget round`);
      if (command === "status") {
        const [progress] = await client.getAttributes(flowId, roundState);
        console.log(JSON.stringify({ flowId, runId: info.runId, dexStatus: info.status, progress }, null, 2));
        return;
      }

      const result = await client.waitForFlow(flowId, waitSeconds * 1_000);
      if (result.status !== "completed") throw new Error(`Round ${flowId} ended with status ${result.status}`);
      const report = result.singleOutput(roundStateCodec);
      console.log(JSON.stringify({ flowId, runId: info.runId, ...report }, null, 2));
    } finally {
      await client.close();
    }
  } finally {
    cache.close();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof LongPollTimeoutError) {
    console.error("The report is pending. Use status to read current progress.");
  } else if (error instanceof FlowAlreadyStartedError) {
    console.error("The round ID already exists with different start input.");
  } else if (error instanceof FlowNotFoundError) {
    console.error("Budget round not found.");
  } else {
    console.error(error instanceof Error ? error.message : error);
  }
  process.exitCode = 1;
});
