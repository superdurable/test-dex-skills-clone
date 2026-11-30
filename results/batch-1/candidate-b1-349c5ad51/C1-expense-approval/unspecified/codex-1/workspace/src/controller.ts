import { createHash } from 'node:crypto';
import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, RpcLockConflictError } from '@superdurable/dex';
import { setTimeout as delay } from 'node:timers/promises';
import { Claim, Decision, ExpenseClaimFlow, state } from './claim.js';

export class ClaimController {
  constructor(private readonly client: Client, private readonly flow: ExpenseClaimFlow) {}
  async start(claim: Claim) {
    if (![claim.claimNumber, claim.employee, claim.manager, claim.financeDirector, claim.description].every(x => typeof x === 'string' && x.trim().length > 0) || !Number.isSafeInteger(claim.amountCents) || claim.amountCents <= 0) throw new TypeError('Invalid claim');
    const id = this.id(claim.claimNumber);
    const canonical = JSON.stringify([claim.claimNumber, claim.employee, claim.manager, claim.financeDirector, claim.amountCents, claim.description]);
    const requestId = createHash('sha256').update(canonical).digest('hex');
    const runId = await this.client.startFlow(this.flow, id, claim, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
    return { flowId: id, runId };
  }
  async decide(claimNumber: string, decision: Decision) {
    for (let attempt = 0; ; attempt++) {
      try { return await this.client.invokeRPC(this.flow.decideClaim, this.id(claimNumber), decision); }
      catch (error) {
        if (error instanceof RpcLockConflictError && attempt < 20) { await delay(50); continue; }
        if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) return { accepted: false, reason: 'Claim is closed or unavailable' };
        throw error;
      }
    }
  }
  async read(claimNumber: string) { const [claim] = await this.client.getAttributes(this.id(claimNumber), state); return claim; }
  private id(claimNumber: string) { return `expense-${createHash("sha256").update(claimNumber).digest("hex")}`; }
}
