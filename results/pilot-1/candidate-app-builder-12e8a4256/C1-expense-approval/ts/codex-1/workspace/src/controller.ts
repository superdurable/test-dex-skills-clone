import { createHash } from "node:crypto";
import { Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, RpcLockConflictError } from '@superdurable/dex';
import { claimState, ExpenseClaimFlow, type Claim, type ClaimState, type Decision, type DecisionResult } from './expense-claim.js';

const flowId = (number: string) => `expense-${createHash("sha256").update(number).digest("hex")}`;
function validate(claim: Claim): void {
  if (![claim.claimNumber, claim.employee, claim.manager, claim.financeDirector, claim.description].every(x => typeof x === 'string' && x.trim().length > 0) || !Number.isSafeInteger(claim.amountCents) || claim.amountCents <= 0) throw new TypeError('Claim fields must be nonempty and amountCents must be a positive safe integer');
}
export class ExpenseController {
  constructor(private readonly client: Client, private readonly flow: ExpenseClaimFlow) {}
  async startClaim(claim: Claim, requestId: string): Promise<{ claimNumber: string }> {
    validate(claim);
    if (!requestId) throw new TypeError('A stable start request ID is required');
    try {
      await this.client.startFlow(this.flow, flowId(claim.claimNumber), claim, { requestId: `start:${requestId}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
    } catch (e) { if (e instanceof FlowAlreadyStartedError) throw new Error('Claim number already exists', { cause: e }); throw e; }
    return { claimNumber: claim.claimNumber };
  }
  // actor must come from a trusted authentication boundary, never directly from untrusted input.
  async decideClaim(claimNumber: string, decision: Decision, requestId: string): Promise<DecisionResult> {
    if (!requestId) throw new TypeError('A stable decision request ID is required');
    for (let attempt = 0; ; attempt++) {
      try { return await this.client.invokeRPCWithOptions(this.flow.submitDecision, flowId(claimNumber), decision, { requestId: `decision:${requestId}` }); }
      catch (e) {
        if (e instanceof RpcLockConflictError && attempt < 10) { await new Promise(resolve => setTimeout(resolve, 30 * (attempt + 1))); continue; }
        if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) {
          const state = await this.getClaim(claimNumber);
          if (!state) throw e;
          return { accepted: false, reason: 'Decision not accepted: claim is no longer awaiting a decision' };
        }
        throw e;
      }
    }
  }
  async getClaim(claimNumber: string): Promise<ClaimState | undefined> {
    const [state] = await this.client.getAttributes(flowId(claimNumber), claimState);
    // A deadline can pass while the escalation Step is waiting for a Worker.
    if (state?.status === 'manager' && Date.now() >= state.deadline) return { ...state, status: 'financeDirector' };
    return state;
  }
}
