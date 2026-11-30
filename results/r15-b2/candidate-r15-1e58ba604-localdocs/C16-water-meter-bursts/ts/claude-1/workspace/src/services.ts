// HTTP client for the provided consumption and leak-detection services.
export interface Reading {
  readonly meterId: string;
  readonly sequence: number;
  readonly volumeLiters: number;
}

export interface Services {
  addToConsumption(reading: Reading, signal: AbortSignal): Promise<void>;
  checkLeak(reading: Reading, signal: AbortSignal): Promise<boolean>;
}

const CALL_TIMEOUT_MS = 15_000;

export function httpServices(baseUrl: string): Services {
  async function post(path: string, body: unknown, signal: AbortSignal): Promise<any> {
    const response = await fetch(baseUrl + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${path} failed: ${response.status} ${text}`);
    return JSON.parse(text);
  }
  return {
    async addToConsumption(r, signal) {
      await post("/consumption/readings", {
        reference: `${r.meterId}:${r.sequence}`, // stable key: the service ignores repeats
        meter_id: r.meterId,
        sequence: r.sequence,
        volume_liters: r.volumeLiters,
      }, signal);
    },
    async checkLeak(r, signal) {
      const out = await post("/leak-detection/checks", {
        meter_id: r.meterId, sequence: r.sequence, volume_liters: r.volumeLiters,
      }, signal);
      return out.leak_suspected === true;
    },
  };
}
