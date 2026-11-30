import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Client, InitialAttribute, openBlobCache } from "@superdurable/dex";
import { agreementState, initialState } from "./agreement.js";
import { createRegistry, dexAddress } from "./registry.js";

const USAGE = `Usage
  control start AGREEMENT_ID TOTAL_EXPORTS
  control state AGREEMENT_ID
  control run-next AGREEMENT_ID [--request-id ID]
  control skip-next AGREEMENT_ID [--request-id ID]
  control retry-failed AGREEMENT_ID EXPORT_NUMBER [--request-id ID]
  control skip-failed AGREEMENT_ID EXPORT_NUMBER [--request-id ID]`;

function positiveInteger(input: string): number {
  const value = Number(input);
  if (!/^[1-9][0-9]*$/.test(input) || !Number.isSafeInteger(value)) {
    throw new Error("Expected a positive integer for the export count or number");
  }
  return value;
}

function requestKey(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { help: { type: "boolean", short: "h" }, "request-id": { type: "string" } },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }

  const [command, agreementId, number] = positionals;
  const takesNumber = command === "start" || command === "retry-failed" || command === "skip-failed";
  const isMutation = command === "run-next" || command === "skip-next"
    || command === "retry-failed" || command === "skip-failed";
  if ((!isMutation && command !== "start" && command !== "state")
    || !agreementId?.trim() || positionals.length !== (takesNumber ? 3 : 2)
    || (values["request-id"] !== undefined && (!isMutation || !values["request-id"].trim()))) {
    throw new Error(USAGE);
  }

  const exportNumber = number === undefined ? undefined : positiveInteger(number);
  const operationId = values["request-id"] ?? randomUUID();
  const options = { requestId: requestKey(command, number ?? "", operationId) };
  const { agreement, registry } = createRegistry();
  const cacheParent = ".dex-cache";
  mkdirSync(cacheParent, { recursive: true });
  const directory = mkdtempSync(join(cacheParent, "controller-"));
  const cache = openBlobCache({ directory, maxBytes: 16 * 1024 ** 2 });
  let client: Client | undefined;

  try {
    client = new Client(registry, cache, { serverAddress: dexAddress() });
    if (command === "start" && exportNumber !== undefined) {
      const runId = await client.startFlow(agreement, agreementId, undefined, {
        requestId: requestKey("start", String(exportNumber)),
        ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(agreementState, initialState(exportNumber))],
      });
      console.log(JSON.stringify({ agreementId, runId }, null, 2));
    } else if (command === "state") {
      const state = await client.invokeRPC(agreement.readState, agreementId);
      console.log(JSON.stringify(state, null, 2));
    } else {
      const result = command === "run-next" || command === "skip-next"
        ? await client.invokeRPCWithOptions(agreement.changeNextExport, agreementId, {
          action: command === "run-next" ? "run" : "skip",
        }, options)
        : await client.invokeRPCWithOptions(agreement.resolveFailedExport, agreementId, {
          action: command === "retry-failed" ? "retry" : "skip",
          exportNumber: exportNumber!,
        }, options);
      console.log(JSON.stringify({ ...result, requestId: operationId }, null, 2));
      if (!result.accepted) {
        process.exitCode = 2;
      }
    }
  } catch (error) {
    if (isMutation) {
      console.error(`Request ID for a repeat of this command: ${operationId}`);
    }
    throw error;
  } finally {
    try {
      await client?.close();
    } finally {
      cache.close();
      rmSync(directory, { recursive: true });
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
