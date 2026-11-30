import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { GymController } from "./controller.js";

const app = await GymController.start(process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801", mkdtempSync(join(tmpdir(), "gym-cache-")));
const gym = `t${randomUUID().slice(0, 8)}`;
try {
  assert.equal(await app.joinGym(gym), true);
  const m = { card: " abc-12345", name: "Ada", tier: "gold", waiverSignedOn: "2026-01-02", beltCertified: false };
  assert.equal((await app.registerMember(gym, m)).status, "created");
  assert.equal((await app.registerMember(gym, { ...m, card: "ABC-12345" })).status, "exists");
  // concurrent updates of the same member: both fields survive
  await Promise.all([
    app.updateMember(gym, "ABC-12345", { beltCertified: true }),
    app.updateMember(gym, "abc-12345 ", { tier: "platinum" }),
    ...Array.from({ length: 20 }, (_, i) => app.registerMember(gym, { ...m, card: `X-${i}` })),
  ]);
  const got = await app.getMember(gym, "aBc-12345");
  assert.equal(got?.tier, "platinum");
  assert.equal(got?.beltCertified, true);
  assert.equal(await app.getMember(gym, "nope"), undefined);
  // check-ins: 10,250 would be slow; do 250 concurrently across a page boundary
  await Promise.all(Array.from({ length: 250 }, (_, i) => app.checkIn(gym, `x-${i % 20}`)));
  const p1 = await app.getCheckInPage(gym);
  assert.equal(p1.entries.length, 50);
  const p2 = await app.getCheckInPage(gym, p1.olderPageToken);
  const p3 = await app.getCheckInPage(gym, p2.olderPageToken);
  assert.equal(p2.entries.length, 100);
  assert.equal(p3.entries.length, 100);
  assert.equal(p3.olderPageToken, undefined);
  assert.deepEqual((await app.getCheckInPage(gym, p1.olderPageToken)).entries, p2.entries);
  console.log("ok");
  await app.leaveGym(gym);
  await assert.rejects(app.checkIn(gym, "x-1"));
} finally {
  await app.stop();
}
