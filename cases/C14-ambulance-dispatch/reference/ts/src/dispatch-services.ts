/** Fake geocoding, station directory, rostering, and dispatch services with fixed results. */

export const GEOCODING_PROVIDERS = ["atlas-geo", "beacon-maps", "compass-locate"] as const;
export type GeocodingProvider = (typeof GEOCODING_PROVIDERS)[number];

export interface Location {
  readonly latitude: number;
  readonly longitude: number;
  readonly formattedAddress: string;
}

export interface CrewOffer {
  readonly stationId: string;
  readonly crewId: string;
  readonly arrivalEstimateMinutes: number;
}

/** Each provider bills while a request is open; the abort signal closes the request. */
export class FakeGeocodingService {
  public async locateAddress(
    provider: GeocodingProvider,
    callerAddress: string,
    signal: AbortSignal,
  ): Promise<Location> {
    signal.throwIfAborted();
    const offset = GEOCODING_PROVIDERS.indexOf(provider) * 0.0001;
    return { latitude: 47.6062 + offset, longitude: -122.3321 + offset, formattedAddress: callerAddress.trim() };
  }
}

export class FakeStationDirectory {
  /** Returns the IDs of the stations nearest to the location, nearest first. */
  public nearestStations(_location: Location, count: number): string[] {
    return ["station-12", "station-07", "station-31", "station-04", "station-19"].slice(0, count);
  }
}

/** A station's rostering system: it always offers a crew. */
export class FakeRosteringService {
  public async requestCrew(stationId: string, incidentNumber: string, signal: AbortSignal): Promise<CrewOffer> {
    signal.throwIfAborted();
    return {
      stationId,
      crewId: `${stationId}-crew-for-${incidentNumber}`,
      arrivalEstimateMinutes: 6 + stationId.length % 5,
    };
  }
}

/** Drops a repeated dispatch with the same reference. */
export class FakeDispatchService {
  private readonly dispatchedReferences = new Set<string>();

  public dispatchCrew(crew: CrewOffer, location: Location, reference: string): void {
    if (this.dispatchedReferences.has(reference)) {
      return;
    }
    this.dispatchedReferences.add(reference);
    console.log(`dispatched ${crew.crewId} to ${location.formattedAddress} (${reference})`);
  }
}
