import { AuctionController } from "./auction-controller.js";

// Trivial runner: starts the process and drives every user action once.
const controller = await AuctionController.start(process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801", "./.blob-cache");
try {
  await controller.openLot("demo2");
  console.log(await controller.placeBid("demo2", { bidder: "ann", amountUsd: 10 }));
  console.log(await controller.placeBid("demo2", { bidder: "", amountUsd: 10 }));
  console.log(await controller.placeBid("demo2", { bidder: "bob", amountUsd: 0 }));
  console.log(await controller.getBids("demo2"));
  console.log(await controller.endAuction("demo2", "sold offline"));
  console.log(await controller.getBids("demo2"));
} finally {
  await controller.stop();
}
