import { resolve } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ParkingTreasuryAgreement } from "./agreement.js";
import { ParkingController, TASK_QUEUE } from "./controller.js";
import { ParkingServices } from "./services.js";

const usage = `Usage
  npm run worker
  npm run parking -- start AGREEMENT_ID EXPORT_COUNT
  npm run parking -- state AGREEMENT_ID
  npm run parking -- run-next AGREEMENT_ID EXPORT_NUMBER
  npm run parking -- skip-next AGREEMENT_ID EXPORT_NUMBER
  npm run parking -- retry AGREEMENT_ID EXPORT_NUMBER ROUND
  npm run parking -- skip-failed AGREEMENT_ID EXPORT_NUMBER ROUND`;

const argumentCounts: ReadonlyMap<string, number> = new Map([
  ["worker", 0], ["start", 2], ["state", 1], ["run-next", 2], ["skip-next", 2],
  ["retry", 3], ["skip-failed", 3],
]);

function positiveInteger(value: string, name: string): number {
  const number = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(number)) {
    throw new Error(`${name} must be a positive integer`);
  }
  return number;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || command === "help") {
    console.log(usage);
    return;
  }
  if (argumentCounts.get(command) !== args.length) throw new Error(usage);

  const address = process.env.DEX_ADDRESS ?? "127.0.0.1:8801";
  const servicesUrl = process.env.DEX_TEST_SERVICES_URL?.replace(/\/+$/, "") ?? "";
  if (command === "worker" && !servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const flow = new ParkingTreasuryAgreement(new ParkingServices(servicesUrl));
  const registry = new Registry([flow]);
  const cache = openBlobCache({
    directory: resolve(process.env.DEX_CACHE_DIR ?? ".local/cache"),
    maxBytes: 64 * 1024 * 1024,
  });

  try {
    if (command === "worker") {
      const worker = new Worker(registry, cache, {
        serverAddress: address,
        pull: { taskQueue: TASK_QUEUE, maxConcurrentTasks: 16, reservedRpcTasks: 2 },
      });
      const shutdown = new Promise<void>(resolveShutdown => {
        process.once("SIGINT", resolveShutdown);
        process.once("SIGTERM", resolveShutdown);
      });
      try {
        await worker.start();
        await worker.waitPullRegistered({ timeoutMs: 30_000 });
        console.log(`Parking worker ready (PID ${process.pid}) at ${address}`);
        await shutdown;
      } finally {
        await worker.close();
      }
      return;
    }

    const client = new Client(registry, cache, { serverAddress: address });
    try {
      const controller = new ParkingController(client, flow);
      const [id, number, round] = args;
      if (!id.trim()) throw new Error("Agreement ID is required");
      switch (command) {
        case "start":
          print(await controller.start(id, positiveInteger(number, "Export count")));
          break;
        case "state":
          print(await controller.state(id));
          break;
        case "run-next":
        case "skip-next": {
          const result = await controller.adjustNext(id, {
            exportNumber: positiveInteger(number, "Export number"),
            action: command === "run-next" ? "run" : "skip",
          });
          print(result);
          if (!result.accepted) process.exitCode = 1;
          break;
        }
        case "retry":
        case "skip-failed": {
          const result = await controller.resolveFailure(id, {
            exportNumber: positiveInteger(number, "Export number"),
            round: positiveInteger(round, "Failure round"),
            action: command === "retry" ? "retry" : "skip",
          });
          print(result);
          if (!result.accepted) process.exitCode = 1;
          break;
        }
      }
    } finally {
      await client.close();
    }
  } finally {
    cache.close();
  }
}

function print(output: unknown): void {
  console.log(JSON.stringify(output, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
