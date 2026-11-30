import { createHash } from 'node:crypto';
import { Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, InitialAttribute, RpcLockConflictError } from '@superdurable/dex';
import { claimState, type Claim, type ClaimState, type Decision, type DecisionResult, type ExpenseClaimFlow } from './claim.js';

function validateClaim(c: Claim): void {
  if (!c || typeof c.claimNumber !== 'string' || !c.claimNumber.trim() || typeof c.employee !== 'string' || !c.employee.trim() || typeof c.manager !== 'string' || !c.manager.trim() || typeof c.description !== 'string' || !c.description.trim() || !Number.isSafeInteger(c.amountCents) || c.amountCents <= 0) throw new TypeError('Invalid claim: provide nonempty claimNumber, employee, manager, description and positive integer amountCents.');
}
function validateDecision(d: Decision): void {
  if (!d || typeof d.actor !== 'string' || !d.actor.trim() || !['manager', 'finance_director'].includes(d.source) || !['approved', 'rejected'].includes(d.outcome) || (d.comment !== undefined && typeof d.comment !== 'string')) throw new TypeError('Invalid decision.');
}
export function flowId(claimNumber: string): string { return `expense-${createHash('sha256').update(claimNumber).digest('hex')}`; }
export class ClaimController {
  constructor(private readonly client: Client, private readonly flow: ExpenseClaimFlow) {}
  async submitClaim(claim: Claim): Promise<{ accepted: boolean; claimNumber: string }> {
    validateClaim(claim);
    const clean = { claimNumber: claim.claimNumber, employee: claim.employee, manager: claim.manager, amountCents: claim.amountCents, description: claim.description };
    const auto = clean.amountCents <= 50000;
    const state: ClaimState = { claim: clean, status: auto ? 'approved' : 'manager', ...(auto ? { decision: { source: 'automatic' as const, outcome: 'approved' as const } } : {}) };
    const requestId = createHash('sha256').update(JSON.stringify(clean)).digest('hex');
    try {
      await this.client.startFlow(this.flow, flowId(clean.claimNumber), clean, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW, attributes: [InitialAttribute.of(claimState, state)] });
      return { accepted: true, claimNumber: clean.claimNumber };
    } catch (e) { if (e instanceof FlowAlreadyStartedError) return { accepted: false, claimNumber: clean.claimNumber }; throw e; }
  }
  async decideClaim(claimNumber: string, decision: Decision): Promise<DecisionResult> {
    validateDecision(decision);
    for (let attempt = 0; attempt < 20; attempt++) {
      try { return await this.client.invokeRPC(this.flow.decideClaim, flowId(claimNumber), decision); }
      catch (e) {
        if (e instanceof RpcLockConflictError) { await new Promise(resolve => setTimeout(resolve, 50 + attempt * 20)); continue; }
        if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) {
          const state = await this.getClaim(claimNumber);
          return { accepted: false, reason: state ? 'Claim is no longer awaiting a decision.' : 'Claim not found.' };
        }
        throw e;
      }
    }
    throw new Error('Claim is busy; retry the decision.');
  }
  async getClaim(claimNumber: string): Promise<ClaimState | undefined> {
    try {
      const id = flowId(claimNumber);
      const [state] = await this.client.getAttributes(id, claimState);
      if (state?.status === 'manager') {
        const info = await this.client.describeFlow(id);
        if (Date.now() >= info.startedAt.getTime() + 3 * 24 * 60 * 60 * 1000) return { ...state, status: 'finance_director' };
      }
      return state;
    }
    catch (e) { if (e instanceof FlowNotFoundError) return undefined; throw e; }
  }
}
