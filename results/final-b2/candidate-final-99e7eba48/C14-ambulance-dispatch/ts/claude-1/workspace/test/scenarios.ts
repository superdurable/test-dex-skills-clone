import assert from "node:assert/strict";
import { DispatchController } from "../src/controller.js";
import type { ExternalServices } from "../src/services.js";
import type { Crew } from "../src/types.js";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
  });

const log = { geocodeOpen: new Set<string>(), geocodeAborted: [] as string[], crewAborted: [] as string[], dispatches: [] as string[], dispatchCalls: 0 };
let failProviders: string[] = [];
let timeoutOnceAfterDispatch = true;

const services: ExternalServices = {
  async geocode(provider, address, signal) {
    log.geocodeOpen.add(provider);
    try {
      if (failProviders.includes(provider)) throw new Error("provider down");
      await sleep({ "geo-alpha": 4000, "geo-bravo": 300, "geo-charlie": 4000 }[provider], signal);
      return { latitude: 1, longitude: 2, formattedAddress: `${address}/${provider}` };
    } catch (e) { if (signal.aborted) log.geocodeAborted.push(provider); throw e; }
  },
  async findNearestStations() { return ["S1", "S2", "S3", "S4", "S5"].map((stationId) => ({ stationId, name: stationId })); },
  async requestCrew(stationId, _inc, signal) {
    const delay = { S1: 3000, S2: 200, S3: 4000, S4: 600, S5: 5000 }[stationId]!;
    try { await sleep(delay, signal); } catch (e) { log.crewAborted.push(stationId); throw e; }
    return { crewId: `crew-${stationId}`, stationId, etaMinutes: 7 } satisfies Crew;
  },
  async dispatchCrew(reference) {
    log.dispatchCalls++;
    if (!log.dispatches.includes(reference)) log.dispatches.push(reference); // service drops repeats
    if (timeoutOnceAfterDispatch) { timeoutOnceAfterDispatch = false; throw new Error("timeout after dispatching"); }
  },
};

const controller = await DispatchController.start(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801", services);
try {
  // 1. first location wins, others aborted; fastest two crews dispatched once each despite a post-dispatch timeout
  const n1 = `t1-${process.pid}`;
  await controller.reportIncident({ incidentNumber: n1, address: "1 Main St" });
  await controller.reportIncident({ incidentNumber: n1, address: "1 Main St" });
  const out = await controller.waitForOutcome(n1, 60_000);
  const view = await controller.getIncident(n1);
  console.log(JSON.stringify({ out, view, log: { ...log, geocodeOpen: [...log.geocodeOpen] } }));
  assert.equal(out.provider, "geo-bravo");
  assert.deepEqual(out.dispatchedCrews.map((c) => c.stationId).sort(), ["S2", "S4"]);
  assert.deepEqual(view.dispatchedCrews.map((c) => c.stationId).sort(), ["S2", "S4"]);
  assert.deepEqual([...log.geocodeAborted].sort(), ["geo-alpha", "geo-charlie"]);
  assert.deepEqual([...log.crewAborted].sort(), ["S1", "S3", "S5"]);
  assert.equal(log.dispatches.length, 2);
  assert.ok(log.dispatchCalls >= 3, "retry happened with same references");

  // 2. a failing provider is given up on, the others still count
  failProviders = ["geo-bravo"];
  const n2 = `t2-${process.pid}`;
  await controller.reportIncident({ incidentNumber: n2, address: "2 Main St" });
  const out2 = await controller.waitForOutcome(n2, 120_000);
  assert.notEqual(out2.provider, "geo-bravo");
  console.log("scenario 2 ok", out2.provider);
} finally {
  await controller.stop();
}
