import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { openAuctionApplication } from "./application.js";
import type { AuctionController } from "./controller.js";

const usage = `Usage with DEX_FLOW_SERVICE_ADDRESS set:
  npm start -- worker
  npm start -- start <auction-id> [request-id]
  npm start -- bid <auction-id> <bidder> <amount-usd> [request-id]
  npm start -- close <auction-id> <closing-note> [request-id]
  npm start -- status <auction-id>
  npm start -- bids <auction-id> [before-sequence]`;

async function command(controller: AuctionController, action: string, args: string[]) {
  const [id, first, second, third] = args;
  if (!id) throw new Error(usage);

  switch (action) {
    case "start":
      if (args.length <= 2) return controller.startAuction(id, first);
      break;
    case "bid":
      if (args.length === 3 || args.length === 4) {
        return controller.placeBid(id, { bidder: first, amountUsd: Number(second) }, third);
      }
      break;
    case "close":
      if (first !== undefined && args.length <= 3) return controller.closeAuction(id, first, second);
      break;
    case "status":
      if (args.length === 1) return controller.getStatus(id);
      break;
    case "bids":
      if (args.length <= 2) return controller.listBids(id, first === undefined ? undefined : Number(first));
      break;
  }
  throw new Error(usage);
}

async function main(): Promise<void> {
  const [action, ...args] = process.argv.slice(2);
  if (action === "--help" || action === undefined) {
    console.log(usage);
    return;
  }
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS;
  if (!serverAddress) throw new Error("Set DEX_FLOW_SERVICE_ADDRESS to your Dex server address.");

  const runWorker = action === "worker";
  if (runWorker && args.length !== 0) throw new Error(usage);

  await mkdir(".local", { recursive: true });
  const cacheDirectory = await mkdtemp(join(".local", "cache-"));
  let stopWorker = () => {};
  const workerStopped = new Promise<void>((resolve) => { stopWorker = resolve; });
  if (runWorker) {
    process.once("SIGINT", stopWorker);
    process.once("SIGTERM", stopWorker);
  }

  try {
    const application = await openAuctionApplication({ serverAddress, cacheDirectory, runWorker });
    try {
      if (runWorker) {
        console.log(`Auction Worker ready on ${serverAddress} (PID ${process.pid}).`);
        await workerStopped;
      } else {
        console.log(JSON.stringify(await command(application.controller, action, args), null, 2));
      }
    } finally {
      await application.close();
    }
  } finally {
    process.off("SIGINT", stopWorker);
    process.off("SIGTERM", stopWorker);
    await rm(cacheDirectory, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
