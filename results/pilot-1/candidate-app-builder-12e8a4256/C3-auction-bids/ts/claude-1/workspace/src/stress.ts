import { AuctionController } from "./auction-controller.js";
const c = await AuctionController.start("127.0.0.1:8801", "./.blob-cache");
try {
  const lot = `stress-${process.pid}`;
  await c.openLot(lot);
  const N = 2300;
  const results = await Promise.all(Array.from({ length: N }, (_, i) => c.placeBid(lot, { bidder: `b${i % 7}`, amountUsd: i + 1 })));
  console.log("accepted", results.filter((r) => r.accepted).length, "of", N);
  for (let i = 0; i < 100; i++) { if ((await c.getLotStatus(lot)).bidCount === N) break; await new Promise((r) => setTimeout(r, 200)); }
  let view = await c.getBids(lot); let pages = 1; let total = view.bids.length; const first = view.bids[0];
  console.log("first", first, "count", view.bidCount);
  while (view.nextBefore !== undefined) { view = await c.getBids(lot, view.nextBefore); pages++; total += view.bids.length; }
  console.log("pages", pages, "retained", total, "last", view.bids.at(-1));
  console.log(await c.endAuction(lot, "done"), await c.placeBid(lot, { bidder: "z", amountUsd: 1 }));
  await new Promise((r) => setTimeout(r, 1500));
  console.log(await c.getLotStatus(lot));
} finally { await c.stop(); }
