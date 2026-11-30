import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { Client, IdReusePolicy, LongPollTimeoutError, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { BudgetRevisionRoundFlow, roundAttributes, type RoundInput } from "./flow.js";

/**
 * Minimal controller.
 *   node dist/controller.js worker                         run the Worker (keep running)
 *   node dist/controller.js start <roundId> <file.json>    start a round; file: {"adjustments":[{"department":"Marketing","amount_usd":1000}]}
 *   node dist/controller.js status <roundId>               outcomes so far, and the report when the round ended
 *   node dist/controller.js report <roundId>               print the readable report
 *   node dist/controller.js wait <roundId> [timeoutSec]    wait for the round to end, print the report
 * The round has no human actions: approvals are checked by the approval service.
 * Server address: DEX_SERVER_ADDRESS (default 127.0.0.1:8801).
 */
const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const cacheDir = process.env.DEX_CACHE_DIR ?? (await mkdtemp(join(tmpdir(), "budget-round-cache-")));

const flow = new BudgetRevisionRoundFlow();
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: cacheDir, maxBytes: 256 << 20 });
const [cmd, roundId, arg] = process.argv.slice(2);

async function main(): Promise<void> {
  if (cmd === "worker") {
    const worker = new Worker(registry, blobCache, { serverAddress });
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    console.log(`worker ready pid=${process.pid}`);
    const stop = async () => { await worker.close(); blobCache.close(); process.exit(0); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    await new Promise<void>(() => {});
    return;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  try {
    if (!roundId) throw new Error("round id required");
    if (cmd === "start") {
      const input = JSON.parse(await readFile(arg!, "utf8")) as RoundInput;
      validate(input);
      const runId = await client.startFlow(flow, roundId, input, {
        requestId: `start-${roundId}`, // a repeated start of the same round attaches instead of duplicating
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      console.log(JSON.stringify({ roundId, runId }));
    } else if (cmd === "status") {
      const [outcomes, total, report] = await client.getAttributes(roundId, roundAttributes.outcomes, roundAttributes.total, roundAttributes.reportData);
      const info = await client.describeFlow(roundId);
      console.log(JSON.stringify({ status: info.status, departments: total?.pending, finished: outcomes?.length ?? 0, outcomes: outcomes ?? [], report }, null, 2));
    } else if (cmd === "report") {
      const [text] = await client.getAttributes(roundId, roundAttributes.reportText);
      console.log(text ?? "(round has not ended yet)");
    } else if (cmd === "wait") {
      const deadline = Date.now() + Number(arg ?? 3600) * 1000;
      for (;;) {
        try {
          const result = await client.waitForFlow(roundId, 30_000);
          console.log(result.status);
          const [text] = await client.getAttributes(roundId, roundAttributes.reportText);
          console.log(text ?? "(no report)");
          break;
        } catch (e) {
          if (!(e instanceof LongPollTimeoutError) || Date.now() > deadline) throw e;
        }
      }
    } else {
      throw new Error("unknown command");
    }
  } finally {
    await client.close();
    blobCache.close();
  }
}

function validate(input: RoundInput): void {
  const seen = new Set<string>();
  for (const a of input.adjustments) {
    if (!a.department || typeof a.amount_usd !== "number") throw new Error(`invalid adjustment ${JSON.stringify(a)}`);
    if (seen.has(a.department)) throw new Error(`duplicate department ${a.department}`);
    seen.add(a.department);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
