import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAuctionApp } from "./app.js";
import { AuctionController } from "./controller.js";

// Walks through every user action against a running Dex Server (default 127.0.0.1:8801).
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const cacheDirectory = await mkdtemp(join(tmpdir(), "auction-"));
const app = await startAuctionApp(serverAddress, cacheDirectory);
try {
  const auction = new AuctionController(app.client, app.lotFlow);
  const lotId = `demo-${process.pid}`;
  console.log(await auction.openLot(lotId));
  console.log(await auction.placeBid(lotId, "ada", 100));
  console.log(await auction.placeBid(lotId, "", 100)); // refused: no bidder
  console.log(await auction.placeBid(lotId, "bob", -5)); // refused: amount
  console.log(await auction.endAuction(lotId, "Thanks all"));
  // Bids are recorded a moment after they are accepted; wait for the lot to show as ended.
  for (let tries = 0; tries < 100 && (await auction.getLotStatus(lotId))?.status !== "ended"; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  console.log(await auction.getLotStatus(lotId));
  console.log(await auction.listBids(lotId));
} finally {
  await app.stop();
  await rm(cacheDirectory, { recursive: true, force: true });
}
