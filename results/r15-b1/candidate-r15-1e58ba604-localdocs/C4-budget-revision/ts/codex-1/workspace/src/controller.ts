import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy } from "@superdurable/dex";
import { parseRound } from "./budget-round.js";
import { createRegistry, flowId, openCache, serverAddress } from "./registry.js";

const usage = `Usage
  npm run round -- start YYYY-QN adjustments.json
  npm run round -- state [RUN_ID]
  npm run round -- report [RUN_ID]`;

function write(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function main(args: string[]): Promise<void> {
  const [command, identifier, path] = args;
  if (command === "--help" || command === "-h") {
    console.log(usage);
    return;
  }
  const starting = command === "start" && args.length === 3;
  const reading = (command === "state" || command === "report") && args.length <= 2;
  if (!starting && !reading) throw new Error(usage);
  const input = starting
    ? parseRound({ quarter: identifier, adjustments: JSON.parse(await readFile(path, "utf8")) })
    : undefined;

  const { round, registry } = createRegistry();
  const cache = openCache("controller");
  try {
    const client = new Client(registry, cache, { serverAddress });
    try {
      if (input) {
        const requestId = createHash("sha256").update(JSON.stringify(input)).digest("hex");
        const runId = await client.startFlow(round, flowId, input, {
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
          ignoreAlreadyStarted: true,
          requestId,
        });
        write({ flowId, runId, quarter: input.quarter });
        return;
      }

      const latest = identifier ? undefined : await client.describeFlow(flowId);
      const runId = identifier ?? latest?.runId;
      const status = await client.invokeRPC(round.readRound, flowId, runId);
      if (command === "report" && status?.status !== "completed") {
        throw new Error(`Report for round ${runId} is pending. Inspect it with the state command.`);
      }
      write({ flowId, runId, ...(status ?? { status: "initializing" }) });
    } finally {
      await client.close();
    }
  } finally {
    cache.close();
  }
}

await main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof FlowAlreadyStartedError) {
    console.error("Another round is active on the shared spreadsheet.");
  } else if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
    console.error("No retained round matches that request.");
  } else {
    console.error(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = 1;
});
