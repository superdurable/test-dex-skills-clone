import { RoomConflictError, TryAgainError } from "./room-app.js";
import { RoomController } from "./controller.js";
import { createFakeKeyCardService } from "./key-cards.js";

// Usage: node dist/main.js <dex-server-address> [hotelCode] [roomNumber]
const [serverAddress, hotel = "H1", number = "101"] = process.argv.slice(2);
if (!serverAddress) throw new Error("usage: main <dex-server-address> [hotelCode] [roomNumber]");

const keyCards = createFakeKeyCardService();
const controller = await RoomController.start(serverAddress, keyCards);
const show = (label: string, value: unknown) =>
  console.log(label, JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? Number(v) : v)));

show("register", await controller.registerRoom(hotel, number, "deluxe", "extra towels"));
const stopWatching = new AbortController();
const seen: bigint[] = [];
void (async () => {
  for await (const state of controller.watchRoom(hotel, number, stopWatching.signal)) {
    seen.push(state.revision);
    show("  [front desk sees]", state);
  }
})().catch((e) => console.error(e));

show("register again (same)", await controller.registerRoom(hotel, number, "deluxe", "extra towels"));
try {
  await controller.registerRoom(hotel, number, "suite");
} catch (error) {
  if (!(error instanceof RoomConflictError)) throw error;
  console.log("register with different details refused:", error.message);
}

// Concurrent changes from different devices: each is applied or told to try again, none is lost.
const outcomes = await Promise.allSettled([
  controller.changeRoomStatus(hotel, number, "occupied"),
  controller.updateHousekeepingNotes(hotel, number, "do not disturb"),
  controller.changeRateClass(hotel, number, "suite"),
  controller.markRoomCleaned(hotel, number, "2026-11-24T10:00:00Z"),
]);
for (const o of outcomes) {
  if (o.status === "rejected" && !(o.reason instanceof TryAgainError)) throw o.reason;
  console.log("change:", o.status === "fulfilled" ? "applied" : "try again");
}
await new Promise((r) => setTimeout(r, 1000));
show("room", await controller.getRoom(hotel, number));
console.log("key-card setups:", keyCards.calls.length);

stopWatching.abort();
await controller.stop();
process.exit(0);
