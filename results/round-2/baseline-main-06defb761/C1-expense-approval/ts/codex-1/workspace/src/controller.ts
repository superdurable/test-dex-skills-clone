import { createHash } from 'node:crypto';
import { Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, InitialAttribute, RpcLockConflictError } from '@superdurable/dex';
import { Claim, ClaimState, Decision, DecisionResult, ExpenseClaimFlow, claimState } from './claim.js';

export class ClaimController {
  constructor(private readonly client: Client, private readonly flow: ExpenseClaimFlow) {}
  private id(number: string) { return `expense-${createHash('sha256').update(number).digest('hex')}`; }
  async startClaim(claim: Claim, requestId: string): Promise<string> {
    if (!claim.claimNumber || !claim.employee || !claim.manager || !claim.financeDirector || !claim.description || !Number.isSafeInteger(claim.amountCents) || claim.amountCents <= 0 || !requestId) throw new TypeError('Invalid claim or request ID');
    const id = this.id(claim.claimNumber);
    const state: ClaimState = { claim, status: claim.amountCents <= 50000 ? 'approved' : 'awaiting_manager' };
    try { await this.client.startFlow(this.flow, id, claim, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW, attributes: [InitialAttribute.of(claimState, state)] }); }
    catch (error) { if (error instanceof FlowAlreadyStartedError) throw new Error('Claim number already exists', { cause: error }); throw error; }
    return id;
  }
  async decideClaim(number: string, decision: Decision): Promise<DecisionResult> {
    if (!decision.requestId || !decision.actor || !['manager', 'financeDirector'].includes(decision.role) || !['approved', 'rejected'].includes(decision.outcome) || (decision.comment !== undefined && typeof decision.comment !== 'string')) throw new TypeError('Invalid decision');
    for (let attempt = 0; attempt < 8; attempt++) {
      try { return await this.client.invokeRPCWithOptions(this.flow.decideClaim, this.id(number), decision, { requestId: decision.requestId }); }
      catch (error) {
        if (error instanceof RpcLockConflictError) { await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1))); continue; }
        if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) {
          const state = await this.getClaim(number);
          if (state?.decision?.requestId === decision.requestId) return { accepted: true };
          return { accepted: false, reason: state ? 'Claim has already been decided.' : 'Claim not found.' };
        }
        throw error;
      }
    }
    throw new Error('Claim is busy; retry this decision with the same request ID');
  }
  async getClaim(number: string): Promise<ClaimState | undefined> {
    try { const [state] = await this.client.getAttributes(this.id(number), claimState); return state; }
    catch (error) { if (error instanceof FlowNotFoundError) return undefined; throw error; }
  }
}
