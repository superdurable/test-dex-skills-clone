import assert from "node:assert/strict";
import { GymController, GymNotOpenError, MemberAlreadyExistsError, TryAgainError } from "./controller.js";

const controller = await GymController.start(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
const gym = `demo-${Date.now().toString(36)}`;
try {
  await controller.openGym(gym);
  await controller.openGym(gym); // no-op

  // card normalization
  const m = await controller.registerMember(gym, { cardNumber: " abc-12345", name: "Ada", tier: "gold", waiverSignedOn: "2026-01-02" });
  assert.equal(m.cardNumber, "ABC-12345");
  await assert.rejects(controller.registerMember(gym, { cardNumber: "ABC-12345", name: "X", tier: "basic" }), MemberAlreadyExistsError);
  assert.equal((await controller.getMember(gym, "aBc-1 2345"))?.name, "Ada");

  // concurrent registrations of different members, then concurrent updates of one member
  await Promise.all(Array.from({ length: 40 }, (_, i) => controller.registerMember(gym, { cardNumber: `m-${i}`, name: `M${i}`, tier: "basic" })));
  for (let i = 0; i < 40; i++) assert.equal((await controller.getMember(gym, ` M-${i}`))?.name, `M${i}`);
  const outcomes = await Promise.allSettled([
    controller.updateMember(gym, "m-1", { tier: "gold" }),
    controller.updateMember(gym, "M-1", { beltCertified: true }),
  ]);
  for (const o of outcomes) assert.ok(o.status === "fulfilled" || o.reason instanceof TryAgainError);
  const m1 = (await controller.getMember(gym, "m-1"))!;
  for (const [i, o] of outcomes.entries()) if (o.status === "fulfilled") assert.ok(i === 0 ? m1.tier === "gold" : m1.beltCertified);
  console.log("m-1 after concurrent updates", m1, outcomes.map((o) => o.status));

  // check-ins: 250 entries, with segments of GYM_SEGMENT_CAPACITY
  const base = Date.parse("2026-06-01T10:00:00Z");
  for (let i = 0; i < 250; i += 25) {
    await Promise.all(Array.from({ length: 25 }, (_, k) => controller.checkIn(gym, ` m-${(i + k) % 40}`, base + (i + k) * 1000)));
  }
  await new Promise((r) => setTimeout(r, 2000));
  const first = await controller.getCheckInPage(gym);
  assert.equal(first.entries.length, 100);
  const again = await controller.getCheckInPage(gym, first.pageToken);
  assert.deepEqual(again, first);
  const second = await controller.getCheckInPage(gym, first.olderPageToken);
  const third = await controller.getCheckInPage(gym, second.olderPageToken);
  assert.equal(second.entries.length, 100);
  assert.equal(third.entries.length, 50);
  assert.equal(third.olderPageToken, undefined);
  const all = [...first.entries, ...second.entries, ...third.entries];
  assert.equal(new Set(all.map((e) => e.at)).size, 250, "every check-in once");
  const times = all.map((e) => Date.parse(e.at));
  const batches = times.map((t) => Math.floor((t - base) / 25000)); // batches of 25 were sequential
  assert.deepEqual(batches, [...batches].sort((a, b) => b - a), "newest first");
  await controller.checkIn(gym, "m-3");
  assert.deepEqual(await controller.getCheckInPage(gym, second.pageToken), second, "old page unchanged by new check-in");
  console.log("log ok; segment counts", await controller.segmentCount(gym, 0));

  await controller.closeGym(gym);
  await assert.rejects(controller.getMember(gym, "m-1"), GymNotOpenError);
  await assert.rejects(controller.checkIn(gym, "m-1"), GymNotOpenError);
  await controller.openGym(gym);
  assert.equal(await controller.getMember(gym, "m-1"), undefined, "reopened gym is empty");
  await controller.closeGym(gym);
  console.log("ALL OK");
} finally {
  await controller.stop();
}
