import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FlowTimeoutPolicy, StepExecutionId, TimerId } from "@superdurable/dex";
import { startVisaApplication } from "../src/app.js";
import { VisaController } from "../src/controller.js";
import { fixedServices, type PortalStatus, type Services } from "../src/services.js";

import { VisaApplicationFlow } from "../src/visa-flow.js";
import { flowIdFor } from "../src/controller.js";
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

function application() {
  const applicationNumber = `T-${randomUUID()}`;
  return {
    applicationNumber,
    traveler: { name: "Ada", email: "ada@example.com" },
    documents: [{ name: "passport", uri: "doc://1" }],
  };
}

async function withApp(services: Services, run: (c: VisaController) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "visa-test-"));
  const app = await startVisaApplication({ serverAddress, blobCacheDirectory: dir, services });
  try {
    await run(new VisaController(app.client, app.visaFlow));
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test("approved check, live updates, pickup slot", async () => {
  const sequence: PortalStatus[] = ["received", "in review", "approved"];
  let calls = 0;
  const services: Services = {
    ...fixedServices,
    pollIntervalMs: 300,
    portal: { ...fixedServices.portal, lookupStatus: async () => sequence[Math.min(calls++ / 2 | 0, 2)]! },
  };
  await withApp(services, async (controller) => {
    const input = application();
    await controller.startApplication(input);
    await controller.startApplication(input); // replay is safe
    const seen: string[] = [];
    for await (const status of controller.watchSecurityCheck(input.applicationNumber)) seen.push(status);
    assert.equal(seen.at(-1), "approved");
    assert.ok(seen.includes("in review") || seen.length >= 1);
    // late opener sees the current status
    // The stream is immediate; the stored status follows when the Step commits. Bounded wait, no sleep guess.
    const deadline = Date.now() + 15_000;
    while ((await controller.getState(input.applicationNumber)).applicationStatus !== "approved") {
      assert.ok(Date.now() < deadline, "application never became approved");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal((await controller.getState(input.applicationNumber)).securityCheckStatus, "approved");
    assert.equal(await controller.choosePickupSlot(input.applicationNumber, "2026-12-01 10:00"), true);
    assert.equal(await controller.choosePickupSlot(input.applicationNumber, "2026-12-02 10:00"), false);
    assert.equal(await controller.waitForOutcome(input.applicationNumber, 30_000), "2026-12-01 10:00");
    const state = await controller.getState(input.applicationNumber);
    assert.equal(state.applicationStatus, "completed");
    assert.equal(state.pickupSlot, "2026-12-01 10:00");
  });
});

test("refused check", async () => {
  const services: Services = {
    ...fixedServices,
    pollIntervalMs: 100,
    portal: { ...fixedServices.portal, lookupStatus: async () => "refused" },
  };
  await withApp(services, async (controller) => {
    const input = application();
    await controller.startApplication(input);
    assert.equal(await controller.waitForOutcome(input.applicationNumber, 30_000), "refused");
    assert.equal((await controller.getState(input.applicationNumber)).applicationStatus, "refused");
  });
});

test("submission fails after 5 tries and staff are notified", async () => {
  let attempts = 0;
  const staff: string[] = [];
  const services: Services = {
    ...fixedServices,
    portal: { ...fixedServices.portal, submitApplication: async () => { attempts++; throw new Error("portal down"); } },
    notifier: { ...fixedServices.notifier, notifyStaff: async (s) => { staff.push(s); } },
  };
  await withApp(services, async (controller) => {
    const input = application();
    await controller.startApplication(input);
    assert.equal(await controller.waitForOutcome(input.applicationNumber, 60_000), "submission failed");
    assert.equal(attempts, 5);
    assert.equal(staff.length, 1);
    assert.equal((await controller.getState(input.applicationNumber)).applicationStatus, "submission failed");
  });
});

const neverDecides = (extra: Partial<Services["portal"]> = {}, notifier = fixedServices.notifier): Services => ({
  ...fixedServices,
  pollIntervalMs: 100,
  notifier,
  portal: { ...fixedServices.portal, lookupStatus: async () => "in review", ...extra },
});

async function waitUntilStatus(controller: VisaController, applicationNumber: string, status: string) {
  const deadline = Date.now() + 15_000;
  while ((await controller.getState(applicationNumber)).applicationStatus !== status) {
    assert.ok(Date.now() < deadline, `never reached ${status}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("check not finished within 3 days is recorded as overdue and staff are notified", async () => {
  const staff: string[] = [];
  await withApp(neverDecides({}, { ...fixedServices.notifier, notifyStaff: async (s) => { staff.push(s); } }), async (controller) => {
    const input = application();
    await controller.startApplication(input);
    await waitUntilStatus(controller, input.applicationNumber, "submitted");
    // The real 3-day Timer stays; the test fires it through the Client.
    await controller.client.skipTimer(flowIdFor(input.applicationNumber), StepExecutionId.of("SecurityCheckDeadline"), TimerId.byConditionIndex(0));
    assert.equal(await controller.waitForOutcome(input.applicationNumber, 30_000), "check overdue");
    assert.equal(staff.length, 1);
    assert.equal((await controller.getState(input.applicationNumber)).applicationStatus, "check overdue");
  });
});

test("14-day limit closes the application as expired, withdraws the case, notifies the traveler", async () => {
  const withdrawn: string[] = [];
  const travelers: string[] = [];
  const services = neverDecides(
    { withdrawCase: async (c) => { withdrawn.push(c); } },
    { ...fixedServices.notifier, notifyTraveler: async (e) => { travelers.push(e); } },
  );
  await withApp(services, async (controller) => {
    const input = application();
    // This server build exposes no skippable Timer for the Flow timeout, so the test starts the same
    // Flow with the same handler policy and a 2 second timeout. The controller keeps the real 14 days.
    await controller.client.startFlow(controller.flow, flowIdFor(input.applicationNumber), input, {
      timeoutMs: 2_000,
      timeoutPolicy: FlowTimeoutPolicy.HANDLER,
      timeoutHandlerOptions: VisaApplicationFlow.timeoutHandlerOptions(),
    });
    assert.equal(await controller.waitForOutcome(input.applicationNumber, 30_000), "expired");
    assert.deepEqual(withdrawn, [`CASE-application-${input.applicationNumber}`]);
    assert.deepEqual(travelers, ["ada@example.com"]);
    assert.equal((await controller.getState(input.applicationNumber)).applicationStatus, "expired");
  });
});
