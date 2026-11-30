import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy,
  InitialAttribute, RpcLockConflictError, type Registry,
} from "@superdurable/dex";
import { handled, received, type MeterProgress, type MeterReadingsFlow, type Reading } from "./meter-flow.js";

export type Ingest = "started" | "queued" | "duplicate";

/** Minimal controller: the gateway calls ingest() for every reading it receives. */
export class MeterController {
  constructor(private readonly client: Client, private readonly flow: MeterReadingsFlow) {}

  async ingest(reading: Reading): Promise<Ingest> {
    const id = reading.meterId;
    const msg = `${id}:${reading.sequence}`;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        // No active run: start one with this reading. Same request ID => a resend attaches, not restarts.
        await this.client.startFlow(this.flow, id, reading, {
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
          requestId: `start:${msg}`,
          ignoreAlreadyStarted: true,
          attributes: [InitialAttribute.of(received, [reading.sequence]), InitialAttribute.of(handled, 0)],
        });
        return "started";
      } catch (e) {
        if (!(e instanceof FlowAlreadyStartedError)) throw e;
      }
      try {
        const r = await this.client.invokeRPCWithOptions(this.flow.submitReading, id, reading, {
          requestId: `submit:${msg}`,
        });
        return r === "duplicate" ? "duplicate" : "queued";
      } catch (e) {
        // The run closed in the meantime (or is closing): start a new one. Lock conflict: back off.
        if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) continue;
        if (e instanceof RpcLockConflictError) { await new Promise((r) => setTimeout(r, 50 * (attempt + 1))); continue; }
        throw e;
      }
    }
    throw new Error(`reading ${msg} not confirmed; the gateway should send it again`);
  }

  /** Progress of the meter's current/latest run, or undefined if the meter never had a run. */
  async progress(meterId: string): Promise<MeterProgress | undefined> {
    try {
      const [rec, done] = await this.client.getAttributes(meterId, received, handled);
      return { received: (rec ?? []).length, handled: done ?? 0 };
    } catch (e) {
      if (e instanceof Error && e.constructor.name === "FlowNotFoundError") return undefined;
      throw e;
    }
  }
}
