import type { Reading } from "./meter-flow.js";

export class MeterServices {
  constructor(private readonly baseUrl: URL) {}

  recordConsumption(reading: Reading, signal: AbortSignal): Promise<void> {
    return this.post("consumption/readings", {
      ...reading,
      reference: JSON.stringify([reading.meter_id, reading.sequence]),
    }, signal);
  }

  checkForLeak(reading: Reading, signal: AbortSignal): Promise<void> {
    return this.post("leak-detection/checks", reading, signal);
  }

  private async post(path: string, body: Reading & { reference?: string }, signal: AbortSignal): Promise<void> {
    const response = await fetch(new URL(path, this.baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`POST /${path} returned HTTP ${response.status}`);
    }
    await response.arrayBuffer();
  }
}
