import { openAuctionApplication } from "./controller.js";

async function main(args: string[]): Promise<void> {
  const [command, auctionId, value, requestId] = args;
  const commands = ["worker", "start", "bid", "close", "status", "bids"];
  if (!commands.includes(command) || (command !== "worker" && !auctionId)) {
    throw new Error("Usage: auction worker | start ID [REQUEST_ID] | bid ID BID_JSON [REQUEST_ID] | close ID NOTE [REQUEST_ID] | status ID | bids ID [CURSOR]");
  }

  const app = await openAuctionApplication({
    serverAddress: process.env.DEX_ADDRESS ?? "127.0.0.1:8801",
    cacheDirectory: process.env.AUCTION_CACHE_DIR ?? `.local/cache-${process.pid}`,
    runWorker: command === "worker",
  });
  const auction = app.controller;

  try {
    let result: unknown;
    switch (command) {
      case "worker":
        await new Promise<void>((resolve) => {
          process.once("SIGINT", resolve);
          process.once("SIGTERM", resolve);
          console.log(`Auction Worker ready (PID ${process.pid}).`);
        });
        return;
      case "start":
        result = { auctionId, runId: await auction.startAuction(auctionId, value) };
        break;
      case "bid":
        result = await auction.placeBid(auctionId, value === undefined ? null : JSON.parse(value), requestId);
        break;
      case "close":
        result = await auction.closeAuction(auctionId, value, requestId);
        break;
      case "status":
        result = await auction.getStatus(auctionId);
        break;
      case "bids":
        result = await auction.listBids(auctionId, value === undefined ? undefined : Number(value));
        break;
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await app.close();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
