import { AuctionController } from "./controller.js";

// Demo driver: node dist/main.js <serverAddress>  (address printed by `dexcli dev`)
const serverAddress = process.argv[2] ?? "localhost:8801";
const controller = await AuctionController.start(serverAddress, "./.blob-cache");
try {
  const lot = `demo-${process.argv[3] ?? "1"}`;
  await controller.openLot(lot, "Antique clock");
  console.log(await controller.placeBid(lot, "", 5));
  console.log(await controller.placeBid(lot, "ann", 0));
  const results = await Promise.all(
    Array.from({ length: 2_300 }, (_, i) => controller.placeBid(lot, `bidder-${i}`, 10 + i)),
  );
  console.log("accepted", results.filter((r) => r.accepted).length);
  console.log(await controller.getLot(lot));
  console.log(await controller.closeAuction(lot, "Sold to the room"));
  await new Promise((r) => setTimeout(r, 3000));
  console.log(await controller.getLot(lot));
  console.log(await controller.placeBid(lot, "late", 1));
  let page = await controller.getBids(lot);
  let total = 0, pages = 0;
  console.log("newest", page.bids[0], page.bids.length);
  for (;;) {
    total += page.bids.length; pages++;
    if (page.olderPageToken === undefined) break;
    page = await controller.getBids(lot, page.olderPageToken);
  }
  console.log({ pages, total, oldest: page.bids.at(-1) });
} finally {
  await controller.stop();
}
