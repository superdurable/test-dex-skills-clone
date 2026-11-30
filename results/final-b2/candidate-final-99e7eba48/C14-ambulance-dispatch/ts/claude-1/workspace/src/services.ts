import type { Crew, GeocodingProvider, Location, Station } from "./types.js";

/**
 * External services. Each call that holds a billed or reserving request open
 * receives an AbortSignal: aborting it must end the request at the provider
 * (geocoding is billed per minute; a station request holds a crew).
 */
export interface ExternalServices {
  geocode(provider: GeocodingProvider, address: string, signal: AbortSignal): Promise<Location>;
  findNearestStations(location: Location, count: number): Promise<readonly Station[]>;
  requestCrew(stationId: string, incidentNumber: string, signal: AbortSignal): Promise<Crew>;
  /** Idempotent on `reference`: a repeat with the same reference is dropped by the service. */
  dispatchCrew(reference: string, incidentNumber: string, crew: Crew): Promise<void>;
}

/** Fixed-result stand-ins for the real services. */
export function createFixedServices(): ExternalServices {
  return {
    async geocode(provider, address) {
      return { latitude: 52.37, longitude: 4.9, formattedAddress: `${address} (via ${provider})` };
    },
    async findNearestStations() {
      return ["S1", "S2", "S3", "S4", "S5"].map((stationId) => ({ stationId, name: `Station ${stationId}` }));
    },
    async requestCrew(stationId) {
      return { crewId: `crew-${stationId}`, stationId, etaMinutes: 5 + Number(stationId.slice(1)) };
    },
    async dispatchCrew() {},
  };
}
