import { setTimeout as delay } from 'node:timers/promises';

export type Location = { lat: number; lon: number };
export type Crew = { station: string; crew: string; etaMinutes: number };
export const providers = ['atlas', 'beacon', 'compass'] as const;
const stations = [
  { id: 'station-1', lat: 47.600, lon: -122.330 },
  { id: 'station-2', lat: 47.610, lon: -122.320 },
  { id: 'station-3', lat: 47.620, lon: -122.340 },
  { id: 'station-4', lat: 47.630, lon: -122.310 },
  { id: 'station-5', lat: 47.640, lon: -122.350 },
  { id: 'station-6', lat: 47.650, lon: -122.300 },
];
// These functions model cancellable open requests. Cancellation closes the request.
export async function geocode(provider: string, _address: string, signal: AbortSignal): Promise<Location> {
  await delay(({ atlas: 200, beacon: 500, compass: 800 } as Record<string, number>)[provider], undefined, { signal });
  return { lat: 47.6062, lon: -122.3321 };
}
export function nearestStations(location: Location): string[] {
  const radians = (n: number) => n * Math.PI / 180;
  const distance = (s: typeof stations[number]) => {
    const a = Math.sin(radians(s.lat - location.lat) / 2) ** 2 + Math.cos(radians(location.lat)) * Math.cos(radians(s.lat)) * Math.sin(radians(s.lon - location.lon) / 2) ** 2;
    return 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };
  return [...stations].sort((a, b) => distance(a) - distance(b)).slice(0, 5).map(s => s.id);
}
export async function requestCrew(station: string, signal: AbortSignal): Promise<Crew> {
  const n = Number(station.split('-')[1]);
  await delay(n * 150, undefined, { signal });
  return { station, crew: `crew-${n}`, etaMinutes: 4 + n };
}
// The real service must durably deduplicate this reference, including after timeouts.
const dispatched = new Map<string, Crew>();
export async function dispatchCrew(crew: Crew, reference: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const previous = dispatched.get(reference);
  if (previous && previous.crew !== crew.crew) throw new Error('dispatch reference reused for a different crew');
  dispatched.set(reference, crew);
}
