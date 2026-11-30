import type { Incident } from "./incident.js";

export const providers = ["atlas-geo", "beacon-maps", "compass-locate"] as const;
export type Provider = typeof providers[number];

export interface Location {
  provider: Provider;
  latitude: number;
  longitude: number;
  formatted_address: string;
}

export interface Crew {
  station_id: string;
  crew_id: string;
  arrival_estimate_minutes: number;
}

export interface DispatchReceipt {
  dispatch_number: string;
  crew_id: string;
  reference: string;
}

export class EmergencyServices {
  constructor(private readonly baseUrl: string) {}

  locate(provider: Provider, incident: Incident, signal: AbortSignal): Promise<Location> {
    return this.request<Location>(`/geocoding/${provider}/locate`, signal, 185_000, incident);
  }

  async nearest(location: Location, signal: AbortSignal): Promise<string[]> {
    const { latitude, longitude } = location;
    const query = new URLSearchParams({ latitude: String(latitude), longitude: String(longitude) });
    const { stations } = await this.request<{ stations: { station_id: string }[] }>(
      `/stations/nearest?${query}`, signal, 5_000,
    );
    const ids = stations.map(({ station_id }) => station_id);
    if (ids.length !== 5 || new Set(ids).size !== 5 || ids.some(id => !id)) {
      throw new Error("The directory did not return five distinct stations");
    }
    return ids;
  }

  async firstTwoCrews(
    stations: string[],
    incident: Incident,
    location: Location,
    signal: AbortSignal,
  ): Promise<[Crew, Crew]> {
    const withdrawal = new AbortController();
    const requestSignal = AbortSignal.any([signal, withdrawal.signal]);
    const offers: Crew[] = [];
    const { latitude, longitude } = location;

    const requests = stations.map(async station => {
      const crew = await this.request<Crew>(
        `/rostering/stations/${encodeURIComponent(station)}/crew-requests`,
        requestSignal,
        305_000,
        { incident_number: incident.incident_number, latitude, longitude },
      );
      if (requestSignal.aborted || offers.some(offer => offer.crew_id === crew.crew_id)) return;
      offers.push(crew);
      if (offers.length === 2) withdrawal.abort();
    });

    // The second offer aborts immediately. Drain the aborted requests before returning.
    await Promise.allSettled(requests);
    signal.throwIfAborted();
    const [first, second] = offers;
    if (!first || !second) throw new Error("Fewer than two stations supplied distinct crews");
    return [first, second];
  }

  async dispatch(
    incident: Incident,
    location: Location,
    crew: Crew,
    reference: string,
    signal: AbortSignal,
  ): Promise<DispatchReceipt> {
    const receipt = await this.request<DispatchReceipt>("/dispatch/crews", signal, 10_000, {
      reference,
      incident_number: incident.incident_number,
      station_id: crew.station_id,
      crew_id: crew.crew_id,
      latitude: location.latitude,
      longitude: location.longitude,
    });
    if (receipt.reference !== reference || receipt.crew_id !== crew.crew_id || !receipt.dispatch_number) {
      throw new Error("Dispatch returned a receipt that does not match the request");
    }
    return receipt;
  }

  private async request<T>(path: string, signal: AbortSignal, timeoutMs: number, body?: object): Promise<T> {
    const response = await fetch(new URL(path, this.baseUrl), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      redirect: "error",
      ...(body && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${path.split("?")[0]} returned HTTP ${response.status}`);
    }
    return await response.json() as T;
  }
}
