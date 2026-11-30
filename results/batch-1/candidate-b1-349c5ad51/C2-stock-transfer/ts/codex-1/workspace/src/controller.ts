import { Client, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy } from '@superdurable/dex';
import { status, recovery, TransferFlow } from './transfer.js';
import type { Transfer } from './warehouse.js';

/** Caller chooses a unique ID per immutable transfer request; reuse the same ID and input on retry. */
export class TransferController {
  constructor(private client: Client, private flow: TransferFlow) {}
  async startTransfer(id: string, transfer: Transfer): Promise<string> {
    if (!id) throw new TypeError('Transfer ID is required');
    try {
      await this.client.startFlow(this.flow, id, transfer, {requestId: `transfer:${id}`, ignoreAlreadyStarted:true, idReusePolicy:IdReusePolicy.DISALLOW});
      return id;
    } catch (e) { if (e instanceof FlowAlreadyStartedError) throw new Error('Transfer ID is already in use', {cause:e}); throw e; }
  }
  async readTransfer(id: string): Promise<{status:string; recovery?:string} | undefined> {
    try { const [s,r] = await this.client.getAttributes(id,status,recovery); return {status:s ?? 'in progress', recovery:r}; }
    catch(e) { if(e instanceof FlowNotFoundError) return undefined; throw e; }
  }
}
