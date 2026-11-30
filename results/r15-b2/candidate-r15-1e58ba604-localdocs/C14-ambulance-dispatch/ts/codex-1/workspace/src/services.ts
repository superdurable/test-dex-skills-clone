export const geocodingProviders = ["atlas-geo", "beacon-maps", "compass-locate"] as const;

export type GeocodingProvider = (typeof geocodingProviders)[number];

export interface Location {
  provider: GeocodingProvider;
  latitude: number;
  longitude: number;
  formattedAddress: string;
}

export interface CrewOffer {
  stationId: string;
  crewId: string;
  arrivalEstimateMinutes: number;
}

export interface DispatchReceipt {
  dispatchNumber: string;
  reference: string;
}

export const lookupCallMs = 180_000;
export const crewCallMs = 300_000;
export const shortCallMs = 10_000;

export class DispatchServices {
  constructor(private readonly baseUrl?: string) {}

  checkConfiguration(): void {
    this.endpoint("/");
  }

  async locate(
    provider: GeocodingProvider, address: string, incidentNumber: string, signal: AbortSignal,
  ): Promise<Location> {
    const result = await this.request(`/geocoding/${provider}/locate`, lookupCallMs, signal, {
      incident_number: incidentNumber,
      address,
    });
    const latitude = result.latitude;
    const longitude = result.longitude;
    if (result.provider !== provider || typeof result.formatted_address !== "string" ||
        typeof latitude !== "number" || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
        typeof longitude !== "number" || !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
      throw new Error(`Invalid location response from ${provider}`);
    }
    return { provider, latitude, longitude, formattedAddress: result.formatted_address };
  }

  async nearest(location: Location, signal: AbortSignal): Promise<string[]> {
    const query = new URLSearchParams({
      latitude: String(location.latitude),
      longitude: String(location.longitude),
    });
    const { stations } = await this.request(`/stations/nearest?${query}`, shortCallMs, signal);
    if (!Array.isArray(stations) || stations.length !== 5) {
      throw new Error("Station directory must return five stations");
    }
    const ids = stations.map((station: unknown) => {
      const { station_id } = jsonObject(station);
      return nonemptyString(station_id, "station_id");
    });
    if (new Set(ids).size !== 5) {
      throw new Error("Station directory returned duplicate stations");
    }
    return ids;
  }

  async requestCrew(
    stationId: string, incidentNumber: string, location: Location, signal: AbortSignal,
  ): Promise<CrewOffer> {
    const result = await this.request(
      `/rostering/stations/${encodeURIComponent(stationId)}/crew-requests`, crewCallMs, signal,
      { incident_number: incidentNumber, latitude: location.latitude, longitude: location.longitude },
    );
    const estimate = result.arrival_estimate_minutes;
    if (result.station_id !== stationId || typeof estimate !== "number" ||
        !Number.isFinite(estimate) || estimate < 0) {
      throw new Error(`Invalid crew response from ${stationId}`);
    }
    return {
      stationId,
      crewId: nonemptyString(result.crew_id, "crew_id"),
      arrivalEstimateMinutes: estimate,
    };
  }

  async dispatch(
    crew: CrewOffer, incidentNumber: string, location: Location, reference: string, signal: AbortSignal,
  ): Promise<DispatchReceipt> {
    const result = await this.request("/dispatch/crews", shortCallMs, signal, {
      reference,
      incident_number: incidentNumber,
      station_id: crew.stationId,
      crew_id: crew.crewId,
      latitude: location.latitude,
      longitude: location.longitude,
    });
    if (result.reference !== reference || result.crew_id !== crew.crewId) {
      throw new Error("Dispatch receipt does not match the requested crew and reference");
    }
    return { dispatchNumber: nonemptyString(result.dispatch_number, "dispatch_number"), reference };
  }

  private endpoint(path: string): URL {
    if (!this.baseUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the services base URL");
    const url = new URL(path.slice(1), this.baseUrl.endsWith("/") ? this.baseUrl : `${this.baseUrl}/`);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
    }
    return url;
  }

  private async request(
    path: string, timeoutMs: number, cancellation: AbortSignal, body?: object,
  ): Promise<Record<string, unknown>> {
    // Fetch abort closes an in-flight request. Connection: close also ends the
    // HTTP connection normally once the response has been consumed.
    const response = await fetch(this.endpoint(path), {
      method: body === undefined ? "GET" : "POST",
      headers: { accept: "application/json", "content-type": "application/json", connection: "close" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([cancellation, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${path} returned HTTP ${response.status}`);
    }
    return jsonObject(await response.json());
  }
}

export function jsonObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

export function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${field} must be a nonempty string`);
  }
  return value;
}
