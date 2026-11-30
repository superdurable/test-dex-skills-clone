// Thin HTTP client for the provided consumption and leak-detection services.
export interface Reading {
  readonly meterId: string;
  readonly sequence: number;
  readonly volumeLiters: number;
}

export interface Services {
  addConsumption(reading: Reading, signal?: AbortSignal): Promise<void>;
  checkLeak(reading: Reading, signal?: AbortSignal): Promise<boolean>;
}

async function post(base: string, path: string, body: unknown, signal?: AbortSignal): Promise<any> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(20_000)]),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${path} failed with ${response.status}: ${text}`); // thrown errors are retried by Dex
  }
  return JSON.parse(text);
}

export function httpServices(baseUrl: string): Services {
  return {
    async addConsumption(reading, signal) {
      await post(baseUrl, "/consumption/readings", {
        reference: `${reading.meterId}:${reading.sequence}`, // the receiver ignores repeats of a reference
        meter_id: reading.meterId,
        sequence: reading.sequence,
        volume_liters: reading.volumeLiters,
      }, signal);
    },
    async checkLeak(reading, signal) {
      const result = await post(baseUrl, "/leak-detection/checks", {
        meter_id: reading.meterId,
        sequence: reading.sequence,
        volume_liters: reading.volumeLiters,
      }, signal);
      return result.leak_suspected === true;
    },
  };
}
