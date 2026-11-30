import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client, IdReusePolicy, FlowNotActiveOrNotFoundError, FlowClosingError, WorkerInvocationError } from '@superdurable/dex';
import { claimState, ExpenseClaimFlow, FINANCE_DIRECTOR, type Claim, type ClaimState, type Decision, type Role } from './expense-claim.js';

export const flowId = (claimNumber: string) => `expense-claim-${Buffer.from(claimNumber).toString('base64url')}`;
export class Controller {
  constructor(private client: Client, private flow: ExpenseClaimFlow) {}
  async start(claim: Claim): Promise<{flowId:string}> {
    if (!claim || ![claim.claimNumber,claim.employee,claim.manager,claim.description].every(v=>typeof v === 'string' && v.trim().length > 0) || !Number.isSafeInteger(claim.amountCents) || claim.amountCents <= 0) throw new TypeError('Claim fields must be nonempty and amountCents must be a positive integer');
    const canonical = JSON.stringify([claim.claimNumber,claim.employee,claim.manager,claim.amountCents,claim.description]);
    const requestId = createHash('sha256').update(canonical).digest('hex');
    const id = flowId(claim.claimNumber);
    await this.client.startFlow(this.flow, id, claim, {requestId, ignoreAlreadyStarted:true, idReusePolicy:IdReusePolicy.DISALLOW});
    return {flowId:id};
  }
  async read(claimNumber: string): Promise<ClaimState | undefined> {
    const [state] = await this.client.getAttributes(flowId(claimNumber), claimState);
    return state;
  }
  async decide(claimNumber: string, actor: string, role: Role, outcome: 'approved'|'rejected', comment?: string): Promise<{result:'accepted'|'not_accepted'|'unknown'; decisionId?:string; state?:ClaimState}> {
    if (!actor || !['manager','finance_director'].includes(role) || !['approved','rejected'].includes(outcome) || (comment !== undefined && typeof comment !== 'string')) throw new TypeError('Invalid decision');
    const before = await this.read(claimNumber);
    if (!before || (role === 'manager' && (before.status !== 'awaiting_manager' || before.claim.manager !== actor)) || (role === 'finance_director' && (before.status !== 'awaiting_finance_director' || actor !== FINANCE_DIRECTOR))) return {result:'not_accepted',state:before};
    const decision: Decision = {id:randomUUID(), actor, role, outcome, ...(comment === undefined ? {} : {comment})};
    try { await this.client.invokeRPC(this.flow.submitDecision, flowId(claimNumber), decision); }
    catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError) && !(error instanceof WorkerInvocationError)) throw error;
      const state = await this.read(claimNumber);
      return {result:state?.decision?.id === decision.id ? 'accepted' : 'not_accepted',decisionId:decision.id,state};
    }
    // Publication is not acceptance. Observe the committed winner or escalation.
    for (let i=0; i<300; i++) {
      const state = await this.read(claimNumber);
      if (state?.decision) return {result:state.decision.id === decision.id ? 'accepted':'not_accepted',decisionId:decision.id,state};
      if (state && state.status !== before.status) return {result:'not_accepted',decisionId:decision.id,state};
      await sleep(100);
    }
    return {result:'unknown',decisionId:decision.id,state:await this.read(claimNumber)};
  }
}
