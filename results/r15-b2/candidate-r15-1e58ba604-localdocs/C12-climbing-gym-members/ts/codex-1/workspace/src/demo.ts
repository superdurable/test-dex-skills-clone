import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { FlowNotActiveOrNotFoundError } from "@superdurable/dex";
import { startGymController } from "./controller.js";
import type { MemberDetails } from "./gym-flow.js";

async function main() {
  const serverAddress = process.env.DEX_ADDRESS;
  if (!serverAddress) throw new Error("Set DEX_ADDRESS to the address of your local Dex server");
  const { controller: gym, close } = await startGymController({
    serverAddress,
    blobCacheDirectory: process.env.DEX_BLOB_CACHE ?? ".local/blob-cache",
  });
  const enrollment = `demo-${randomUUID()}`;
  const otherGym = `${enrollment}-east`;
  const details: MemberDetails = {
    name: "Alex Kim", membershipTier: "Standard", waiverSignedOn: "2026-05-12", belayCertified: false,
  };

  try {
    const firstRun = await gym.joinChain(enrollment);
    const secondRun = await gym.joinChain(otherGym);
    assert.equal((await gym.gymStatus(enrollment)).status, "running");
    const emptyPage = await gym.readCheckIns(enrollment);
    assert.deepEqual(emptyPage.entries, []);

    const registrations = await Promise.all([
      gym.registerMember(enrollment, { ...details, cardNumber: " abc-12345 " }),
      gym.registerMember(enrollment, { ...details, cardNumber: "xyz-50000", name: "Riley Silva" }),
      gym.registerMember(otherGym, { ...details, cardNumber: "ABC-12345", name: "Morgan Lee" }),
    ]);
    assert(registrations.every((result) => result.kind === "registered"));
    assert.equal((await gym.registerMember(enrollment, { ...details, cardNumber: "ABC-12345" })).kind,
      "already-registered");
    assert.equal((await gym.findMember(enrollment, " AbC - 12345"))?.name, "Alex Kim");
    assert.equal((await gym.findMember(otherGym, "abc-12345"))?.name, "Morgan Lee");
    assert.equal(await gym.findMember(enrollment, "missing"), undefined);

    const differentMembers = await Promise.all([
      gym.updateMember(enrollment, {
        cardNumber: "ABC-12345", expectedRevision: 1, changes: { membershipTier: "Plus" },
      }),
      gym.updateMember(enrollment, {
        cardNumber: "xyz-50000", expectedRevision: 1, changes: { belayCertified: true },
      }),
    ]);
    assert(differentMembers.every((result) => result.kind === "updated"));

    const competingChanges: readonly Partial<MemberDetails>[] = [
      { belayCertified: true }, { name: "Alex Rivera Kim" },
    ];
    const competing = await Promise.all(competingChanges.map((changes) => gym.updateMember(enrollment, {
      cardNumber: " abc-12345 ", expectedRevision: 2, changes,
    })));
    assert.deepEqual(competing.map((result) => result.kind).sort(), ["retry", "updated"]);
    const afterRace = await gym.findMember(enrollment, "ABC-12345");
    assert(afterRace);
    const remainingChange = competingChanges[competing.findIndex((result) => result.kind === "retry")];
    assert(remainingChange);
    assert.equal((await gym.updateMember(enrollment, {
      cardNumber: "AbC-12345", expectedRevision: afterRace.revision, changes: remainingChange,
    })).kind, "updated");
    assert.deepEqual(await gym.findMember(enrollment, "abc-12345"), {
      ...details, name: "Alex Rivera Kim", membershipTier: "Plus", belayCertified: true,
      cardNumber: "ABC-12345", revision: 4,
    });

    const requestId = randomUUID();
    const firstCheckIn = await gym.addCheckIn(enrollment, " abc-12345", requestId);
    assert.deepEqual(await gym.addCheckIn(enrollment, "abc-12345", requestId), firstCheckIn);
    const concurrent = await Promise.all([
      gym.addCheckIn(enrollment, " xyz-50000"),
      gym.addCheckIn(enrollment, " abc-12345"),
    ]);
    assert.deepEqual(concurrent.map((entry) => entry.sequence).sort(), [2, 3]);
    for (let sequence = 4; sequence <= 103; sequence++) {
      assert.equal((await gym.addCheckIn(enrollment, "abc-12345")).sequence, sequence);
    }

    const page = await gym.readCheckIns(enrollment);
    assert.deepEqual(page.entries.map((entry) => entry.sequence), Array.from({ length: 100 }, (_, i) => 103 - i));
    assert(page.entries.every((entry, i, entries) => i === 0 || entries[i - 1]!.checkedInAt >= entry.checkedInAt));
    assert(page.nextCursor);
    const tail = await gym.readCheckIns(enrollment, page.nextCursor);
    assert.deepEqual(tail.entries.map((entry) => entry.sequence), [3, 2, 1]);
    assert.equal(tail.nextCursor, null);

    // The second chunk becomes immutable while these cursors remain in use.
    for (let sequence = 104; sequence <= 201; sequence++) {
      assert.equal((await gym.addCheckIn(enrollment, "xyz-50000")).sequence, sequence);
    }
    assert.deepEqual(await gym.readCheckIns(enrollment, page.cursor), page);
    assert.deepEqual(await gym.readCheckIns(enrollment, tail.cursor), tail);
    assert.deepEqual(await gym.readCheckIns(enrollment, emptyPage.cursor), emptyPage);
    assert.equal((await gym.readCheckIns(enrollment)).entries[0]?.sequence, 201);
    assert.deepEqual((await gym.readCheckIns(otherGym)).entries, []);
    await assert.rejects(gym.readCheckIns(otherGym, page.cursor), RangeError);

    assert.equal(await gym.leaveChain(enrollment), "completed");
    assert.equal(await gym.leaveChain(enrollment), "completed");
    assert.equal((await gym.gymStatus(enrollment)).status, "completed");
    await assert.rejects(gym.findMember(enrollment, "abc-12345"), /closed/);
    await assert.rejects(gym.readCheckIns(enrollment, page.cursor), /closed/);
    await assert.rejects(gym.addCheckIn(enrollment, "abc-12345"), FlowNotActiveOrNotFoundError);
    assert.equal((await gym.gymStatus(otherGym)).status, "running");
    await gym.leaveChain(otherGym);

    console.log(JSON.stringify({
      status: "passed",
      enrollments: [{ id: enrollment, runId: firstRun }, { id: otherGym, runId: secondRun }],
      checkInsVerified: 201,
    }, null, 2));
  } finally {
    await close();
  }
}

await main();
