import type { CrewAnswer, DispatchReceipt, DispatchServices, GeoLocation, GeocodeProvider } from "./services.js";

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error("aborted")); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const STATIONS = ["st-1", "st-2", "st-3", "st-4", "st-5", "st-6", "st-7"];
// Station answer delays: st-3 and st-1 answer first, the rest are slower.
const STATION_DELAY_MS: Record<string, number> = {
  "st-1": 400, "st-2": 3000, "st-3": 200, "st-4": 3000, "st-5": 3000, "st-6": 3000, "st-7": 3000,
};

export interface FakeServices extends DispatchServices {
  /** Every call, in order, for inspection by the controller or tests. */
  readonly calls: string[];
  /** Dispatches actually performed (a repeated reference counts once). */
  readonly dispatched: Map<string, CrewAnswer>;
}

/** Fixed-result stand-ins: alpha always fails, bravo answers before charlie. */
export function createFakeServices(): FakeServices {
  const calls: string[] = [];
  const dispatched = new Map<string, CrewAnswer>();
  const timedOutOnce = new Set<string>();
  const location: GeoLocation = { lat: 52.37, lng: 4.89, formattedAddress: "1 Main Street, Springfield" };
  const geocodeDelay: Record<GeocodeProvider, number> = { alpha: 100, bravo: 300, charlie: 5000 };

  return {
    calls,
    dispatched,
    async geocode(provider, _address, signal) {
      calls.push(`geocode:open:${provider}`);
      try {
        await sleep(geocodeDelay[provider], signal);
      } catch (error) {
        calls.push(`geocode:closed:${provider}`);
        throw error;
      }
      if (provider === "alpha") {
        calls.push("geocode:failed:alpha");
        throw new Error("provider alpha unavailable");
      }
      calls.push(`geocode:answered:${provider}`);
      return location;
    },
    nearestStations(_location, count) {
      return STATIONS.slice(0, count);
    },
    async requestCrew(stationId, _reference, signal) {
      calls.push(`crew:request:${stationId}`);
      await sleep(STATION_DELAY_MS[stationId] ?? 3000, signal);
      calls.push(`crew:answered:${stationId}`);
      return { stationId, crewId: `crew-of-${stationId}`, etaMinutes: STATIONS.indexOf(stationId) + 5 };
    },
    async withdrawCrewRequest(stationId, reference) {
      calls.push(`crew:withdraw:${stationId}:${reference}`);
    },
    async dispatchCrew(reference, crew): Promise<DispatchReceipt> {
      const duplicate = dispatched.has(reference);
      if (!duplicate) dispatched.set(reference, crew);
      calls.push(`dispatch:${reference}${duplicate ? ":duplicate" : ""}`);
      // The first call for the first crew dispatches but then times out.
      if (crew.stationId === "st-3" && !timedOutOnce.has(reference)) {
        timedOutOnce.add(reference);
        throw new Error("dispatch service timed out");
      }
      return { reference, status: duplicate ? "duplicate" : "dispatched" };
    },
  };
}
