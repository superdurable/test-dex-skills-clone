import type { IncidentInput } from "./emergency-dispatch-flow.js";

export const GEOCODING_PROVIDERS = ["geo-alpha", "geo-bravo", "geo-charlie"] as const;
export type GeocodingProvider = (typeof GEOCODING_PROVIDERS)[number];

export interface Location {
  readonly latitude: number;
  readonly longitude: number;
  readonly formattedAddress: string;
}

export interface Station {
  readonly stationId: string;
  readonly name: string;
}

export interface Crew {
  readonly crewId: string;
  readonly stationId: string;
  readonly etaMinutes: number;
}

export interface GeocodeRequest extends IncidentInput {
  readonly provider: GeocodingProvider;
}

export interface LocatedIncident extends IncidentInput {
  readonly provider: GeocodingProvider;
  readonly location: Location;
}

/** `crew` is absent when the station could not be reached after all retries. */
export interface StationAnswer {
  readonly stationId: string;
  readonly crew?: Crew;
}

export interface DispatchOrder {
  readonly incidentNumber: string;
  readonly crews: readonly Crew[];
}

export interface IncidentOutcome {
  readonly incidentNumber: string;
  readonly provider: GeocodingProvider;
  readonly location: Location;
  readonly dispatchedCrews: readonly Crew[];
}

/** What dispatchers see. */
export interface IncidentView {
  readonly status: string;
  readonly location?: Location;
  readonly locationProvider?: GeocodingProvider;
  readonly dispatchedCrews: readonly Crew[];
}
