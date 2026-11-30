import { resolve } from "node:path";
import { openAuctionApplication } from "./application.js";

const usage = `Usage:
  npm start -- worker
  npm start -- start AUCTION_ID
  npm start -- bid AUCTION_ID BIDDER AMOUNT_USD [OPERATION_ID]
  npm start -- close AUCTION_ID "CLOSING NOTE" [OPERATION_ID]
  npm start -- read AUCTION_ID [BEFORE_SEQUENCE]`;

async function main(args: string[]): Promise<void> {
  const [command, auctionId, value, extra, operationId] = args;
  switch (command) {
    case "worker":
      if (args.length === 1) break;
      throw new Error(usage);
    case "start":
    case "read":
    case "bid":
    case "close":
      if (auctionId) break;
      throw new Error(usage);
    default:
      throw new Error(usage);
  }

  const application = await openAuctionApplication({
    serverAddress: process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
    cacheDirectory: resolve(process.env.AUCTION_CACHE_DIR ?? ".local/blob-cache"),
    runWorker: command === "worker",
  });

  try {
    const { controller } = application;
    if (command === "worker") {
      await new Promise<void>((done) => {
        const stop = () => {
          process.removeListener("SIGINT", stop);
          process.removeListener("SIGTERM", stop);
          done();
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
        console.log("Auction worker ready.");
      });
      return;
    }

    if (auctionId === undefined) throw new Error(usage);
    let result;
    switch (command) {
      case "start":
        result = await controller.startLot(auctionId);
        break;
      case "bid":
        result = await controller.placeBid(auctionId, {
          bidder: value,
          amountUsd: extra === undefined ? undefined : Number(extra),
        }, operationId);
        if (result.status !== "accepted") process.exitCode = 1;
        break;
      case "close":
        result = await controller.closeLot(auctionId, value ?? "", extra);
        break;
      case "read":
        result = await controller.readLot(auctionId, value === undefined ? undefined : Number(value));
        break;
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await application.close();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
