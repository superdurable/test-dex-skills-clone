import assert from "node:assert/strict";
import { GymController, MemberBusyError } from "./controller.ts";

const c = await GymController.start(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:28801");
const gym = `g${Date.now()}`;
try {
  assert.equal(await c.openGym(gym), true);
  assert.equal(await c.openGym(gym), false);
  await c.registerMember(gym, { cardNumber: " abc-12345", name: "Ann", tier: "basic", waiverSignedOn: "2026-01-02", belayCertified: false });
  assert.equal((await c.getMember(gym, "ABC-12345"))?.name, "Ann");
  // concurrent updates of the same member: no lost change
  const rs = await Promise.allSettled([
    c.updateMember(gym, "abc-12345", { tier: "gold" }), c.updateMember(gym, "ABC-12345 ", { belayCertified: true }),
  ]);
  for (const r of rs) if (r.status === "rejected") assert.ok(r.reason instanceof MemberBusyError, String(r.reason));
  for (const r of rs) if (r.status === "rejected") await c.updateMember(gym, "ABC-12345", r === rs[0] ? { tier: "gold" } : { belayCertified: true });
  const m = await c.getMember(gym, "abc-12345");
  assert.equal(m?.tier, "gold"); assert.equal(m?.belayCertified, true);
  // many different members in parallel
  await Promise.all(Array.from({ length: 40 }, (_, i) => c.registerMember(gym, { cardNumber: `x-${i}`, name: `n${i}`, tier: "basic", waiverSignedOn: null, belayCertified: false })));
  // check-ins, parallel
  await Promise.all(Array.from({ length: 250 }, (_, i) => c.checkIn(gym, `x-${i % 40}`)));
  const p1 = await c.getCheckInPage(gym);
  assert.equal(p1.entries.length, 100); assert.equal(p1.entries[0].seq, 249);
  const p1b = await c.getCheckInPage(gym);
  assert.deepEqual(p1, p1b);
  const p2 = await c.getCheckInPage(gym, p1.nextCursor!);
  const p3 = await c.getCheckInPage(gym, p2.nextCursor!);
  assert.equal(p3.entries.length, 50); assert.equal(p3.nextCursor, null);
  assert.equal(new Set([...p1.entries, ...p2.entries, ...p3.entries].map((e) => e.seq)).size, 250);
  await c.closeGym(gym);
  assert.equal(await c.isOpen(gym), false);
  await assert.rejects(c.getMember(gym, "abc-12345"));
  console.log("OK");
} finally { await c.stop(); }
