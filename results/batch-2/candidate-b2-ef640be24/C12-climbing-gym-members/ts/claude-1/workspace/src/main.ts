import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GymController } from "./controller.js";

// Fixed-result stand-in for the front-desk clock.
let tick = 0;
const fixedClock = () => new Date(Date.UTC(2026, 0, 1, 8, 0, tick++)).toISOString();

const address = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const dir = await mkdtemp(join(tmpdir(), "gym-"));
const gym = await GymController.start(address, dir, fixedClock);
const id = `demo-${process.pid}`;
try {
  await gym.joinChain(id, "Boulder Hall");
  console.log(await gym.registerMember(id, { cardNumber: " abc-12345", name: "Ada", tier: "gold", waiverSignedOn: "2026-01-02", beltCertified: false }));
  console.log(await gym.registerMember(id, { cardNumber: "ABC-12345", name: "Dup", tier: "x", waiverSignedOn: null, beltCertified: false }));
  console.log(await gym.updateMember(id, { cardNumber: "abc-12345 ", beltCertified: true }));
  console.log(await gym.getMember(id, "ABC-12345"));
  for (let i = 0; i < 250; i++) await gym.checkIn(id, i % 2 ? "abc-12345" : " ABC-12345 ");
  await new Promise((r) => setTimeout(r, 1500));
  console.log("count", await gym.checkInCount(id));
  let page = await gym.listCheckIns(id);
  while ("entries" in page) {
    console.log("page", page.entries.length, page.entries[0]?.sequence);
    if (!page.olderPageToken) break;
    page = await gym.listCheckIns(id, page.olderPageToken);
  }
  console.log(await gym.leaveChain(id, "closing"), await gym.gymStatus(id));
  console.log(await gym.getMember(id, "ABC-12345"));
} finally {
  await gym.stop();
  await rm(dir, { recursive: true, force: true });
}
