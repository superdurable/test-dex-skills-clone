// External services the process depends on. The Flow only sees these interfaces.

export type GeocodeProvider = "alpha" | "bravo" | "charlie";
export const GEOCODE_PROVIDERS: readonly GeocodeProvider[] = ["alpha", "bravo", "charlie"];

export interface GeoLocation {
  readonly lat: number;
  readonly lng: number;
  readonly formattedAddress: string;
}

export interface CrewAnswer {
  readonly stationId: string;
  readonly crewId: string;
  readonly etaMinutes: number;
}

export interface DispatchReceipt {
  readonly reference: string;
  /** "duplicate" means the dispatch service had already accepted this reference. */
  readonly status: "dispatched" | "duplicate";
}

export interface DispatchServices {
  /** Opens a billed request; aborting the signal ends it. Rejects when the provider fails. */
  geocode(provider: GeocodeProvider, address: string, signal: AbortSignal): Promise<GeoLocation>;
  /** The ids of the n stations nearest to the location, nearest first. */
  nearestStations(location: GeoLocation, count: number): readonly string[];
  /** Asks the station's rostering system for a crew; it always answers eventually. */
  requestCrew(stationId: string, reference: string, signal: AbortSignal): Promise<CrewAnswer>;
  /** Releases the crew held for the reference. Idempotent. */
  withdrawCrewRequest(stationId: string, reference: string): Promise<void>;
  /** Dispatches a crew. May time out after dispatching; repeats of a reference are dropped. */
  dispatchCrew(reference: string, crew: CrewAnswer): Promise<DispatchReceipt>;
}
