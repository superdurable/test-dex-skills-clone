// HTTP clients for the provided services. Base URL comes from DEX_TEST_SERVICES_URL.
export const PROVIDERS = ["atlas-geo", "beacon-maps", "compass-locate"] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface Location {
  readonly provider: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly formattedAddress: string;
}
export interface StationRef {
  readonly stationId: string;
  readonly distanceKm: number;
}
export interface CrewAnswer {
  readonly stationId: string;
  readonly crewId: string;
  readonly arrivalEstimateMinutes: number;
}

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

// Aborting the signal closes the connection, which ends the request and its billing.
async function call(method: "GET" | "POST", path: string, signal: AbortSignal, body?: unknown): Promise<any> {
  const response = await fetch(baseUrl() + path, {
    method,
    signal,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> HTTP ${response.status}: ${text}`);
  return JSON.parse(text);
}

const within = (signal: AbortSignal, ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);

export async function locate(provider: Provider, incidentNumber: string, address: string, signal: AbortSignal): Promise<Location> {
  const r = await call("POST", `/geocoding/${provider}/locate`, within(signal, 3 * 60_000 + 15_000), {
    address,
    incident_number: incidentNumber,
  });
  return { provider: r.provider ?? provider, latitude: r.latitude, longitude: r.longitude, formattedAddress: r.formatted_address };
}

export async function nearestStations(lat: number, lon: number, signal: AbortSignal): Promise<StationRef[]> {
  const r = await call("GET", `/stations/nearest?latitude=${lat}&longitude=${lon}`, within(signal, 30_000));
  return (r.stations as any[]).slice(0, 5).map((s) => ({ stationId: s.station_id, distanceKm: s.distance_km }));
}

export async function requestCrew(stationId: string, incidentNumber: string, lat: number, lon: number, signal: AbortSignal): Promise<CrewAnswer> {
  const r = await call("POST", `/rostering/stations/${encodeURIComponent(stationId)}/crew-requests`, within(signal, 5 * 60_000 + 15_000), {
    incident_number: incidentNumber,
    latitude: lat,
    longitude: lon,
  });
  return { stationId: r.station_id ?? stationId, crewId: r.crew_id, arrivalEstimateMinutes: r.arrival_estimate_minutes };
}

export async function dispatchCrew(reference: string, incidentNumber: string, a: CrewAnswer, lat: number, lon: number, signal: AbortSignal): Promise<string> {
  const r = await call("POST", "/dispatch/crews", within(signal, 60_000), {
    reference,
    incident_number: incidentNumber,
    station_id: a.stationId,
    crew_id: a.crewId,
    latitude: lat,
    longitude: lon,
  });
  return r.dispatch_number;
}
