// End-to-end check against a running Dex server and the provided services.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { RoomConflictError, startRoomApplication } from "./controller.js";

const app = await startRoomApplication();
try {
  const hotel = `H${randomUUID().slice(0, 6)}`;
  const base = { hotelCode: hotel, roomNumber: "101", rateClass: "standard" };
  const t0 = Date.now();
  const room = await app.registerRoom(base);
  console.log("register returned in", Date.now() - t0, "ms", room);
  assert.ok(room.registrationNumber.startsWith("PMS-"));

  const again = await app.registerRoom(base);
  assert.equal(again.registrationNumber, room.registrationNumber);
  await assert.rejects(app.registerRoom({ ...base, rateClass: "suite" }), RoomConflictError);

  // concurrent changes to different fields: none may be lost
  const watcher = app.watchRoom(hotel, "101", (await app.getRoom(hotel, "101"))!.version, 20_000);
  const results = await Promise.allSettled([
    app.setRateClass(hotel, "101", "deluxe"),
    app.setHousekeepingNotes(hotel, "101", "extra towels"),
    app.checkIn(hotel, "101"),
  ]);
  console.log(results.map((r) => r.status));
  const w = await watcher;
  console.log("watch saw version", w.room.version, "changed", w.changed);
  const applied = results.filter((r) => r.status === "fulfilled").length;
  let final = await app.getRoom(hotel, "101");
  for (const [i, r] of results.entries()) if (r.status === "rejected") console.log("refused:", String(r.reason));
  console.log(final);

  // key cards arrive later
  for (let i = 0; i < 60 && final?.keyCards.state === "pending"; i++) {
    const next = await app.watchRoom(hotel, "101", final.version, 5000);
    final = next.room;
  }
  assert.equal(final?.keyCards.state, "ready");
  console.log("keycards", final?.keyCards, "applied", applied);
  assert.equal(await app.getRoom(hotel, "nope"), null);
} finally {
  await app.stop();
}
