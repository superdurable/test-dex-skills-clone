import type { Reading } from "./meter-flow.js";

export class WaterServices {
  constructor(private readonly baseUrl: URL) {}

  public addConsumption(reading: Reading, signal: AbortSignal): Promise<void> {
    return this.post("consumption/readings", {
      ...reading,
      reference: `${reading.meter_id}:${reading.sequence}`,
    }, signal);
  }

  public checkForLeak(reading: Reading, signal: AbortSignal): Promise<void> {
    return this.post("leak-detection/checks", reading, signal);
  }

  private async post(path: string, body: Reading & { reference?: string }, signal: AbortSignal): Promise<void> {
    const response = await fetch(new URL(path, this.baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    await response.arrayBuffer();
    if (!response.ok) {
      throw new Error(`POST /${path} returned HTTP ${response.status}`);
    }
  }
}
