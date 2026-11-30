export interface Location { latitude: number; longitude: number }
export interface Crew { station: string; crew: string; arrivalMinutes: number }

// These replace the external systems. Real adapters must abort the remote request
// on signal, and dispatch must persistently deduplicate the supplied reference.
export async function geocode(provider: string, _address: string, signal: AbortSignal): Promise<Location> {
  signal.throwIfAborted();
  return { latitude: 47.6062, longitude: -122.3321 };
}
export async function nearestStations(_location: Location, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  return ["station-1", "station-2", "station-3", "station-4", "station-5"];
}
export async function requestCrew(station: string, signal: AbortSignal): Promise<Crew> {
  signal.throwIfAborted();
  return { station, crew: `crew-${station}`, arrivalMinutes: 8 };
}
export async function dispatchCrew(_crew: Crew, _reference: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
}
