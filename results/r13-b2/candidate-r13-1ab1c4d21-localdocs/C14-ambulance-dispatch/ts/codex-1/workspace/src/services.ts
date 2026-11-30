import { setTimeout as delay } from "node:timers/promises";
import type { Incident } from "./ambulance-dispatch.js";

export const geocoders = ["atlas-geo", "beacon-maps", "compass-locate"] as const;
export type Geocoder = typeof geocoders[number];

export interface Location {
  provider: Geocoder;
  latitude: number;
  longitude: number;
  formatted_address: string;
}

export interface Crew {
  station_id: string;
  crew_id: string;
  arrival_estimate_minutes: number;
}

export interface Receipt {
  dispatch_number: string;
  crew_id: string;
  reference: string;
}

class HttpError extends Error {
  constructor(path: string, public readonly status: number) {
    super(`${path} returned HTTP ${status}`);
  }
}

/**
 * Select completed responses in arrival order and close every still-open call
 * before returning. The HTTP contract has no separate withdrawal endpoint.
 */
export async function firstResponses<T>(
  calls: readonly ((signal: AbortSignal) => Promise<T>)[],
  count: number,
  parentSignal: AbortSignal,
): Promise<T[]> {
  parentSignal.throwIfAborted();
  const pending = new AbortController();
  const signal = AbortSignal.any([parentSignal, pending.signal]);
  return new Promise<T[]>((resolve, reject) => {
    const results: T[] = [];
    const errors: unknown[] = [];
    const onAbort = () => finish(() => reject(parentSignal.reason));
    const finish = (settle: () => void) => {
      parentSignal.removeEventListener("abort", onAbort);
      pending.abort();
      settle();
    };

    parentSignal.addEventListener("abort", onAbort, { once: true });
    for (const call of calls) {
      void call(signal).then((result) => {
        if (signal.aborted) return;
        results.push(result);
        if (results.length === count) finish(() => resolve(results));
      }, (error: unknown) => {
        if (signal.aborted) return;
        errors.push(error);
        if (calls.length - errors.length < count) {
          finish(() => reject(new AggregateError(errors, "Too few successful responses")));
        }
      });
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export class DispatchServices {
  readonly #baseUrl: string;

  constructor(baseUrl: string) {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP(S) URL");
    }
    this.#baseUrl = url.toString().replace(/\/+$/, "");
  }

  async #json(path: string, signal: AbortSignal, timeoutMs: number, body?: object): Promise<unknown> {
    const response = await fetch(`${this.#baseUrl}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        connection: "close",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(path, response.status);
    }
    return response.json();
  }

  async locate(provider: Geocoder, incident: Incident, signal: AbortSignal): Promise<Location> {
    const path = `/geocoding/${provider}/locate`;
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      try {
        const result = await this.#json(path, signal, 185_000, incident);
        if (!isRecord(result) || result.provider !== provider ||
          !isNumber(result.latitude) || !isNumber(result.longitude) ||
          !isId(result.formatted_address)) {
          throw new Error(`Invalid location from ${provider}`);
        }
        return {
          provider,
          latitude: result.latitude,
          longitude: result.longitude,
          formatted_address: result.formatted_address,
        };
      } catch (error) {
        signal.throwIfAborted();
        if (attempt === 3 || (error instanceof HttpError && error.status < 500)) throw error;
        await delay(attempt * 500, undefined, { signal });
      }
    }
  }

  async nearestStations(location: Location, signal: AbortSignal): Promise<string[]> {
    const { latitude, longitude } = location;
    const query = new URLSearchParams({ latitude: String(latitude), longitude: String(longitude) });
    const result = await this.#json(`/stations/nearest?${query}`, signal, 10_000);
    if (!isRecord(result) || !Array.isArray(result.stations)) {
      throw new Error("Invalid station directory response");
    }
    const ids = result.stations.map((station: unknown) => {
      if (!isRecord(station) || !isId(station.station_id)) throw new Error("Invalid station ID");
      return station.station_id;
    });
    if (ids.length !== 5 || new Set(ids).size !== 5) {
      throw new Error("The station directory must return five distinct stations");
    }
    return ids;
  }

  async requestCrew(
    stationId: string,
    incident: Incident,
    location: Location,
    signal: AbortSignal,
  ): Promise<Crew> {
    const result = await this.#json(
      `/rostering/stations/${encodeURIComponent(stationId)}/crew-requests`,
      signal,
      305_000,
      { incident_number: incident.incident_number, latitude: location.latitude, longitude: location.longitude },
    );
    if (!isRecord(result) || result.station_id !== stationId ||
      !isId(result.crew_id) || !isNumber(result.arrival_estimate_minutes) ||
      result.arrival_estimate_minutes < 0) {
      throw new Error(`Invalid crew offer from ${stationId}`);
    }
    return {
      station_id: stationId,
      crew_id: result.crew_id,
      arrival_estimate_minutes: result.arrival_estimate_minutes,
    };
  }

  async dispatchCrew(
    incident: Incident,
    location: Location,
    crew: Crew,
    reference: string,
    signal: AbortSignal,
  ): Promise<Receipt> {
    const result = await this.#json("/dispatch/crews", signal, 10_000, {
      reference,
      incident_number: incident.incident_number,
      station_id: crew.station_id,
      crew_id: crew.crew_id,
      latitude: location.latitude,
      longitude: location.longitude,
    });
    if (!isRecord(result) || result.reference !== reference ||
      result.crew_id !== crew.crew_id || !isId(result.dispatch_number)) {
      throw new Error("Invalid dispatch confirmation");
    }
    return { dispatch_number: result.dispatch_number, crew_id: crew.crew_id, reference };
  }
}
