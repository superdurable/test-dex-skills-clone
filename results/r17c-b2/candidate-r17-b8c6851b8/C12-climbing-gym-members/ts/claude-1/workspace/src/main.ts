import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GymController } from "./controller.js";

// Minimal demo: DEX_SERVER_ADDRESS=host:port node dist/main.js
const address = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const gym = process.env.GYM_ID ?? "demo";
const app = await GymController.start(address, mkdtempSync(join(tmpdir(), "gym-cache-")));
try {
  await app.joinGym(gym);
  await app.registerMember(gym, { card: "abc-12345", name: "Ada", tier: "gold", waiverSignedOn: "2026-01-02", beltCertified: false });
  await app.updateMember(gym, " ABC-12345", { beltCertified: true });
  await app.checkIn(gym, "Abc-12345");
  console.log(await app.getMember(gym, " abc-12345 "));
  console.log(await app.getCheckInPage(gym));
  await app.leaveGym(gym);
} finally {
  await app.stop();
}
