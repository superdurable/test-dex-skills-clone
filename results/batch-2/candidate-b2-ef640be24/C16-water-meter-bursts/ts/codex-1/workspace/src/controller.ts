import { createHash } from 'node:crypto';
import { Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy } from '@superdurable/dex';
import { completed, MeterFlow, validateReading, type Reading } from './meter-flow.js';

function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
export function meterFlowId(meterId: string): string { return `meter-${digest(meterId)}`; }

// Calls for a given meter must reach this controller in arrival order. The
// controller serializes admissions within this process and releases its entry
// once the last pending admission finishes.
export class MeterController {
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly client: Client, private readonly flow: MeterFlow) {}
  async acceptReading(raw: Reading): Promise<void> {
    const reading = validateReading(raw);
    const key = reading.meterId;
    const previous = this.pending.get(key) ?? Promise.resolve();
    const current = previous.then(() => this.admit(reading));
    const tail = current;
    // Observe rejection while preserving it for later admissions already queued.
    tail.catch(() => {});
    this.pending.set(key, tail);
    try { await current; } finally { if (this.pending.get(key) === tail) this.pending.delete(key); }
  }
  private async admit(reading: Reading): Promise<void> {
    const id = meterFlowId(reading.meterId);
    const requestId = `reading-${digest(JSON.stringify(reading))}`;
    for (;;) {
      try {
        await this.client.invokeRPCWithOptions(this.flow.publishReading, id, reading, { requestId });
        return;
      } catch (error) {
        if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) throw error;
      }
      try {
        await this.client.startFlow(this.flow, id, reading, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING });
        return;
      } catch (error) {
        if (!(error instanceof FlowAlreadyStartedError) && !(error instanceof FlowClosingError)) throw error;
        // A concurrent starter won, or the old run is closing. Retry admission.
      }
    }
  }
  async readState(meterId: string): Promise<{ completed: number }> {
    const [count] = await this.client.getAttributes(meterFlowId(meterId), completed);
    return { completed: count ?? 0 };
  }
}
