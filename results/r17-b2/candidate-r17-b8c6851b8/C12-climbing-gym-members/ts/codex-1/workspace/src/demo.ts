import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { FlowAlreadyStartedError, FlowNotActiveOrNotFoundError } from "@superdurable/dex";
import { GymClosedError, startGymApplication } from "./controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS;
if (!serverAddress) {
  throw new Error("Set DEX_FLOW_SERVICE_ADDRESS to your local Dex gRPC address");
}

const workDirectory = join(process.cwd(), ".dex-local");
await mkdir(workDirectory, { recursive: true });
const blobCacheDirectory = await mkdtemp(join(workDirectory, "cache-"));
try {
  const { controller, shutdown } = await startGymApplication({ serverAddress, blobCacheDirectory });
  try {
    const suffix = randomUUID().slice(0, 8);
    const gym = await controller.openGym(`north-${suffix}`);
    const otherGym = await controller.openGym(`south-${suffix}`);
    await assert.rejects(controller.openGym(gym.gymId), FlowAlreadyStartedError);
    assert.deepEqual(await controller.getGymState(gym), { phase: "open", checkInCount: 0 });
    const emptyPage = await controller.getCheckIns(gym);

    const ada = {
      cardNumber: " abc-12345 ",
      name: "Ada Patel",
      membershipTier: "Standard",
      waiverSignedOn: "2026-10-24",
      belayCertified: false,
    };
    const max = { ...ada, cardNumber: "XYZ-93018", name: "Max Chen" };
    const [adaRegistration, maxRegistration] = await Promise.all([
      controller.registerMember(gym, ada),
      controller.registerMember(gym, max),
    ]);
    assert.equal(adaRegistration.kind, "registered");
    assert.equal(maxRegistration.kind, "registered");
    assert.equal((await controller.registerMember(gym, { ...ada, cardNumber: "ABC-12345" })).kind, "alreadyRegistered");
    assert.deepEqual(await controller.getMember(gym, "aBc - 12345"), adaRegistration.member);
    assert.equal(await controller.getMember(otherGym, "ABC-12345"), null);

    const adaUpdate = { cardNumber: "ABC-12345", expectedVersion: 1, patch: { belayCertified: true } };
    const maxUpdate = { cardNumber: max.cardNumber, expectedVersion: 1, patch: { membershipTier: "Plus" } };
    const [updatedAda, updatedMax] = await Promise.all([
      controller.updateMember(gym, adaUpdate),
      controller.updateMember(gym, maxUpdate),
    ]);
    assert.equal(updatedAda.kind, "updated");
    assert.equal(updatedMax.kind, "updated");
    const competing = [
      { ...adaUpdate, expectedVersion: 2, patch: { name: "Ada Rao" } },
      { ...adaUpdate, expectedVersion: 2, patch: { membershipTier: "Plus" } },
    ];
    const results = await Promise.all(competing.map((update) => controller.updateMember(gym, update)));
    assert.equal(results.filter((result) => result.kind === "updated").length, 1);
    const conflictIndex = results.findIndex((result) => result.kind === "versionConflict" || result.kind === "busy");
    assert.notEqual(conflictIndex, -1);
    const current = await controller.getMember(gym, ada.cardNumber);
    assert.equal(current?.version, 3);
    const retry = competing[conflictIndex]!;
    assert.equal((await controller.updateMember(gym, { ...retry, expectedVersion: current.version })).kind, "updated");
    const member = await controller.getMember(gym, ada.cardNumber);
    assert.equal(member?.name, "Ada Rao");
    assert.equal(member?.membershipTier, "Plus");
    assert.equal(member?.belayCertified, true);

    const first = await controller.recordCheckIn(gym, ada.cardNumber, "first-scan");
    assert.deepEqual(await controller.recordCheckIn(gym, "ABC-12345", "first-scan"), first);
    const concurrentCheckIns = await Promise.all(
      Array.from({ length: 4 }, () => controller.recordCheckIn(gym, max.cardNumber)),
    );
    assert.deepEqual(concurrentCheckIns.map((entry) => entry.sequence).sort((a, b) => a - b), [2, 3, 4, 5]);
    for (let i = 5; i < 103; i++) {
      await controller.recordCheckIn(gym, i % 2 === 0 ? ada.cardNumber : max.cardNumber);
    }
    const firstPage = await controller.getCheckIns(gym);
    assert.deepEqual(firstPage.entries.map((entry) => entry.sequence), Array.from({ length: 100 }, (_, i) => 103 - i));
    assert(firstPage.entries.every((entry, index) =>
      index === 0 || firstPage.entries[index - 1]!.checkedInAt >= entry.checkedInAt));
    assert(firstPage.nextCursor);
    const older = await controller.getCheckIns(gym, firstPage.nextCursor);
    assert.deepEqual(older.entries.map((entry) => entry.sequence), [3, 2, 1]);
    assert.equal(older.nextCursor, null);

    for (let i = 103; i < 201; i++) {
      await controller.recordCheckIn(gym, ada.cardNumber);
    }
    assert.deepEqual(await controller.getCheckIns(gym, emptyPage.cursor), emptyPage);
    assert.deepEqual(await controller.getCheckIns(gym, firstPage.cursor), firstPage);
    assert.deepEqual(await controller.getCheckIns(gym, firstPage.nextCursor), older);
    assert.equal((await controller.getCheckIns(gym)).entries[0]?.sequence, 201);
    assert.equal((await controller.getCheckIns(otherGym)).entries.length, 0);

    await controller.closeGym(gym);
    await controller.closeGym(gym);
    assert.deepEqual(await controller.getGymState(gym), { phase: "closed", checkInCount: 201 });
    await assert.rejects(controller.getMember(gym, ada.cardNumber), GymClosedError);
    await assert.rejects(controller.getCheckIns(gym, firstPage.cursor), GymClosedError);
    await assert.rejects(controller.recordCheckIn(gym, ada.cardNumber), FlowNotActiveOrNotFoundError);
    assert.equal((await controller.getGymState(otherGym)).phase, "open");
    await controller.closeGym(otherGym);

    const rejoined = await controller.openGym(gym.gymId);
    assert.notEqual(rejoined.runId, gym.runId);
    assert.equal(await controller.getMember(rejoined, ada.cardNumber), null);
    assert.equal((await controller.getCheckIns(rejoined)).entries.length, 0);
    await assert.rejects(controller.getCheckIns(rejoined, firstPage.cursor), RangeError);
    await controller.closeGym(rejoined);
    console.log(JSON.stringify({ gym, otherGym, rejoined, checkIns: 201, verified: true }, null, 2));
  } finally {
    await shutdown();
  }
} finally {
  await rm(blobCacheDirectory, { recursive: true, force: true });
}
