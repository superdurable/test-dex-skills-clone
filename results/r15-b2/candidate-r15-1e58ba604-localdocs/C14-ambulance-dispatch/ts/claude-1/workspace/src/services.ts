// HTTP access to the provided geocoding, station, rostering and dispatch services.
export const GEO_PROVIDERS = ["atlas-geo", "beacon-maps", "compass-locate"] as const;
export type GeoProvider = (typeof GEO_PROVIDERS)[number];

export interface GeoLocation {
  readonly provider: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly formattedAddress: string;
}
export interface CrewAnswer {
  readonly stationId: string;
  readonly crewId: string;
  readonly arrivalEstimateMinutes: number;
}
export interface DispatchResult {
  readonly dispatchNumber: string;
  readonly crewId: string;
  readonly reference: string;
}

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

async function call(method: string, path: string, signal: AbortSignal, body?: unknown): Promise<any> {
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

/** One lookup call. Aborting the signal closes the connection, which ends the request and its billing. */
export async function locate(provider: string, address: string, incidentNumber: string, signal: AbortSignal): Promise<GeoLocation> {
  const r = await call("POST", `/geocoding/${provider}/locate`, signal, { address, incident_number: incidentNumber });
  return { provider: r.provider ?? provider, latitude: r.latitude, longitude: r.longitude, formattedAddress: r.formatted_address };
}

export async function nearestStations(latitude: number, longitude: number, signal: AbortSignal): Promise<string[]> {
  const r = await call("GET", `/stations/nearest?latitude=${latitude}&longitude=${longitude}`, signal);
  return (r.stations as { station_id: string }[]).map((s) => s.station_id);
}

/** Aborting the signal withdraws the crew request so the crew stays free. */
export async function requestCrew(stationId: string, incidentNumber: string, latitude: number, longitude: number, signal: AbortSignal): Promise<CrewAnswer> {
  const r = await call("POST", `/rostering/stations/${encodeURIComponent(stationId)}/crew-requests`, signal, {
    incident_number: incidentNumber,
    latitude,
    longitude,
  });
  return { stationId: r.station_id ?? stationId, crewId: r.crew_id, arrivalEstimateMinutes: r.arrival_estimate_minutes };
}

export async function dispatchCrew(
  reference: string, incidentNumber: string, stationId: string, crewId: string,
  latitude: number, longitude: number, signal: AbortSignal,
): Promise<DispatchResult> {
  const r = await call("POST", "/dispatch/crews", signal, {
    reference, incident_number: incidentNumber, station_id: stationId, crew_id: crewId, latitude, longitude,
  });
  return { dispatchNumber: r.dispatch_number, crewId: r.crew_id, reference: r.reference };
}
