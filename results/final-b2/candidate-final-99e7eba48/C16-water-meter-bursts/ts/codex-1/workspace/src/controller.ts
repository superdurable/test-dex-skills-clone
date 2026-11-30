import { createHash } from 'node:crypto';
import { Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy } from '@superdurable/dex';
import { completed, MeterReadingsFlow, type Reading, validateReading } from './meter-flow.js';

export function meterFlowId(meterId: string): string { return 'meter-' + createHash('sha256').update(meterId).digest('hex'); }
export class Controller {
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly client: Client, private readonly flow: MeterReadingsFlow) {}
  // Serialize admission per meter, preserving the order calls enter this controller.
  async submit(value: unknown): Promise<{flowId: string}> {
    const reading = validateReading(value);
    const flowId = meterFlowId(reading.meterId);
    const previous = this.pending.get(flowId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(() => this.admit(flowId, reading));
    this.pending.set(flowId, current);
    try { await current; return {flowId}; }
    finally { if (this.pending.get(flowId) === current) this.pending.delete(flowId); }
  }
  private async admit(flowId: string, reading: Reading): Promise<void> {
    // A start and a concurrent publisher can race at close. Retry the losing operation.
    for (;;) {
      try { await this.client.invokeRPC(this.flow.submitReading, flowId, reading); return; }
      catch (error) {
        if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) throw error;
      }
      try {
        await this.client.startFlow(this.flow, flowId, reading, {idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING, requestId: createHash('sha256').update(JSON.stringify(reading)).digest('hex'), ignoreAlreadyStarted:true});
        return;
      } catch (error) {
        if (!(error instanceof FlowAlreadyStartedError) && !(error instanceof FlowClosingError)) throw error;
      }
    }
  }
  async state(meterId: string): Promise<{flowId: string; completed: number}> {
    const flowId = meterFlowId(meterId);
    const [count] = await this.client.getAttributes(flowId, completed);
    return {flowId, completed:count ?? 0};
  }
}
