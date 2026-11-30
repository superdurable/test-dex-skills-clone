import {
  Attribute,
  Channel,
  ExecuteFailure,
  IndexType,
  StepList,
  Timer,
  Wait,
  Action,
  declareRPCMethod,
  goTo,
  gracefulComplete,
  jsonCodec,
  stringCodec,
  whenAttributeMatches,
  AttributeMatch,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { PayrollService } from "./services.js";

// ---- Business constants ----------------------------------------------------

const AUTO_APPROVAL_LIMIT_CENTS = 500_00;
const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60_000;

// ---- Types -----------------------------------------------------------------

export interface ClaimRequest {
  readonly claimNumber: string;
  readonly employeeId: string;
  readonly managerId: string;
  readonly amountUsd: number;
  readonly description: string;
}

export type DecisionRole = "MANAGER" | "FINANCE_DIRECTOR" | "AUTO";
export type DecisionKind = "APPROVE" | "REJECT";

export interface Decision {
  readonly role: DecisionRole;
  readonly decidedBy: string;
  readonly decision: DecisionKind;
  readonly comment?: string;
}

export interface DecisionInput {
  readonly approverId: string;
  /** "APPROVE" or "REJECT". A plain string so the Dex Web form can render it. */
  readonly decision: string;
  readonly comment?: string;
}

export interface DecisionOutcome {
  readonly accepted: boolean;
  /** Set when not accepted. */
  readonly reason?: "NOT_YOUR_TURN" | "WRONG_APPROVER" | "ALREADY_DECIDED" | "CLAIM_CLOSED" | "BUSY" | "INVALID_DECISION";
  readonly message: string;
}

export interface RetryOutcome {
  readonly accepted: boolean;
  readonly message: string;
}

export type ClaimStatus = "AWAITING_MANAGER" | "AWAITING_FINANCE_DIRECTOR" | "APPROVED" | "REJECTED" | "PAID";

interface ApplyDecisionInput {
  readonly claim: ClaimRequest;
  readonly decision: Decision;
}

export function validateClaimRequest(value: unknown): ClaimRequest {
  const c = value as Partial<ClaimRequest> | null;
  if (
    c === null || typeof c !== "object" ||
    typeof c.claimNumber !== "string" || c.claimNumber === "" ||
    typeof c.employeeId !== "string" || c.employeeId === "" ||
    typeof c.managerId !== "string" || c.managerId === "" ||
    typeof c.amountUsd !== "number" || !Number.isFinite(c.amountUsd) || c.amountUsd <= 0 ||
    Math.abs(c.amountUsd * 100 - Math.round(c.amountUsd * 100)) > 1e-6 ||
    typeof c.description !== "string"
  ) {
    throw new TypeError("invalid expense claim");
  }
  return {
    claimNumber: c.claimNumber, employeeId: c.employeeId, managerId: c.managerId,
    amountUsd: c.amountUsd, description: c.description,
  };
}

function validateDecision(value: unknown): Decision {
  const d = value as Partial<Decision> | null;
  if (d === null || typeof d !== "object" || typeof d.decidedBy !== "string" ||
      (d.decision !== "APPROVE" && d.decision !== "REJECT") ||
      (d.role !== "MANAGER" && d.role !== "FINANCE_DIRECTOR" && d.role !== "AUTO")) {
    throw new TypeError("invalid decision");
  }
  return { role: d.role, decidedBy: d.decidedBy, decision: d.decision, comment: d.comment };
}

const claimCodec = jsonCodec<ClaimRequest>({ typeName: "ClaimRequest", decode: validateClaimRequest });
const decisionCodec = jsonCodec<Decision>({ typeName: "Decision", decode: validateDecision });
const applyDecisionCodec = jsonCodec<ApplyDecisionInput>({
  typeName: "ApplyDecisionInput",
  decode: (v) => {
    const x = v as ApplyDecisionInput;
    return { claim: validateClaimRequest(x.claim), decision: validateDecision(x.decision) };
  },
});

// ---- Durable state ---------------------------------------------------------

const claim = new Attribute("claim", claimCodec);
// dex:indexed-attribute attribute-key:claim-status index-key:keyword1 index-type:keyword value-type:string description:"Claim status"
const claimStatus = new Attribute("claim-status", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
// dex:indexed-attribute attribute-key:pending-approver-id index-key:keyword2 index-type:keyword value-type:string description:"Who has to decide now"
const pendingApproverId = new Attribute("pending-approver-id", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword2" });
/** The one accepted decision. Its presence closes the decision gate. */
const acceptedDecision = new Attribute("accepted-decision", decisionCodec);
const paymentNumber = new Attribute("payment-number", stringCodec);
const paymentIssue = new Attribute("payment-issue", stringCodec);

const managerDecisions = new Channel("manager-decisions", decisionCodec);
const financeDirectorDecisions = new Channel("finance-director-decisions", decisionCodec);
const paymentRetries = new Channel("payment-retries", stringCodec);

// ---- Steps -----------------------------------------------------------------

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Record the claim and approve it automatically or ask the manager."
class EvaluateClaim implements Step<ClaimRequest> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "EvaluateClaim";
  }
  public execute(context: Context, request: ClaimRequest): StepDecision {
    claim.set(context, request);
    if (Math.round(request.amountUsd * 100) <= AUTO_APPROVAL_LIMIT_CENTS) {
      acceptedDecision.set(context, { role: "AUTO", decidedBy: "system", decision: "APPROVE" });
      claimStatus.set(context, "APPROVED");
      return goTo(ReimburseClaim, request);
    }
    claimStatus.set(context, "AWAITING_MANAGER");
    pendingApproverId.set(context, request.managerId);
    return goTo(AwaitManagerDecision, request);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait for the manager's decision for three days, then escalate to the finance director."
class AwaitManagerDecision implements Step<ClaimRequest> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly financeDirectorId: string) {}
  public getStepType(): string {
    return "AwaitManagerDecision";
  }
  public getStepOptions(): StepOptions {
    // Same locks as the decision RPCs, so a decision and the escalation never interleave.
    return { executeLockAttributes: [claimStatus.lock(), acceptedDecision.lock(), pendingApproverId.lock()] };
  }
  public waitFor(_context: Context, _request: ClaimRequest): Wait {
    return Wait.anyOf(managerDecisions.forOne(), Timer.byDuration(MANAGER_DEADLINE_MS, "manager-deadline"));
  }
  public execute(context: Context, request: ClaimRequest): StepDecision {
    const [decision] = managerDecisions.results(context);
    if (decision !== undefined) {
      return goTo(ApplyDecision, { claim: request, decision });
    }
    if (acceptedDecision.get(context) !== undefined) {
      // The manager's decision was accepted just as the deadline fired; it is in the Channel.
      return goTo(AwaitAcceptedManagerDecision, request);
    }
    claimStatus.set(context, "AWAITING_FINANCE_DIRECTOR");
    pendingApproverId.set(context, this.financeDirectorId);
    return goTo(AwaitFinanceDirectorDecision, request);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Collect the manager decision that was accepted at the moment of escalation."
class AwaitAcceptedManagerDecision implements Step<ClaimRequest> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitAcceptedManagerDecision";
  }
  public waitFor(_context: Context, _request: ClaimRequest): Wait {
    return Wait.until(managerDecisions.forOne());
  }
  public execute(context: Context, request: ClaimRequest): StepDecision {
    const [decision] = managerDecisions.results(context);
    return goTo(ApplyDecision, { claim: request, decision });
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision implements Step<ClaimRequest> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }
  public waitFor(_context: Context, _request: ClaimRequest): Wait {
    return Wait.until(financeDirectorDecisions.forOne());
  }
  public execute(context: Context, request: ClaimRequest): StepDecision {
    const [decision] = financeDirectorDecisions.results(context);
    return goTo(ApplyDecision, { claim: request, decision });
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Record the approval or rejection and route to payment or closure."
class ApplyDecision implements Step<ApplyDecisionInput> {
  public readonly inputCodec = applyDecisionCodec;
  public getStepType(): string {
    return "ApplyDecision";
  }
  public execute(context: Context, input: ApplyDecisionInput): StepDecision {
    pendingApproverId.set(context, "");
    if (input.decision.decision === "APPROVE") {
      claimStatus.set(context, "APPROVED");
      return goTo(ReimburseClaim, input.claim);
    }
    claimStatus.set(context, "REJECTED");
    return gracefulComplete("REJECTED");
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse through payroll with a reference derived from the claim number."
class ReimburseClaim implements Step<ClaimRequest> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly payroll: PayrollService) {}
  public getStepType(): string {
    return "ReimburseClaim";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      // Payroll can be down for hours. Every retry reuses the same reference, so a payment
      // that succeeded before a timeout is never made twice.
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 10 * 60_000, totalDurationMs: 2 * 24 * 60 * 60_000 },
      executeDurability: "sync",
      executeFailure: ExecuteFailure.proceedTo(RecordPaymentFailure),
    };
  }
  public async execute(context: AsyncContext, request: ClaimRequest): Promise<StepDecision> {
    const payment = await this.payroll.reimburse(
      { reference: `expense-claim-${request.claimNumber}`, employeeId: request.employeeId, amountUsd: request.amountUsd },
      context.cancellationSignal,
    );
    paymentNumber.set(context, payment.paymentNumber);
    claimStatus.set(context, "PAID");
    paymentIssue.delete(context);
    return gracefulComplete(payment.paymentNumber);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Flag that payroll could not be reached within the retry budget."
class RecordPaymentFailure implements Step<ClaimRequest> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "RecordPaymentFailure";
  }
  public execute(context: Context, request: ClaimRequest): StepDecision {
    paymentIssue.set(context, `Payroll unavailable: ${context.recoveryError?.detail ?? "unknown"}`);
    return goTo(AwaitPaymentRetry, request);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Wait for finance to ask for another payment attempt."
class AwaitPaymentRetry implements Step<ClaimRequest> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitPaymentRetry";
  }
  public waitFor(_context: Context, _request: ClaimRequest): Wait {
    return Wait.until(paymentRetries.forOne());
  }
  public execute(_context: Context, request: ClaimRequest): StepDecision {
    return goTo(ReimburseClaim, request);
  }
}

// ---- Flow ------------------------------------------------------------------

export class ExpenseClaimFlow implements Flow<ClaimRequest> {
  private readonly evaluateClaim = new EvaluateClaim();
  private readonly awaitManagerDecision: AwaitManagerDecision;
  private readonly awaitAcceptedManagerDecision = new AwaitAcceptedManagerDecision();
  private readonly awaitFinanceDirectorDecision = new AwaitFinanceDirectorDecision();
  private readonly applyDecision = new ApplyDecision();
  private readonly reimburseClaim: ReimburseClaim;
  private readonly recordPaymentFailure = new RecordPaymentFailure();
  private readonly awaitPaymentRetry = new AwaitPaymentRetry();

  public constructor(private readonly financeDirectorId: string, payroll: PayrollService) {
    this.awaitManagerDecision = new AwaitManagerDecision(financeDirectorId);
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<ClaimRequest> {
    return StepList.startStep(this.evaluateClaim).otherSteps(
      this.awaitManagerDecision,
      this.awaitAcceptedManagerDecision,
      this.awaitFinanceDirectorDecision,
      this.applyDecision,
      this.reimburseClaim,
      this.recordPaymentFailure,
      this.awaitPaymentRetry,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claim, claimStatus, pendingApproverId, acceptedDecision, paymentNumber, paymentIssue],
      channels: [managerDecisions, financeDirectorDecisions, paymentRetries],
    };
  }

  // Decision RPCs only validate and publish; Steps apply the decision. The accepted-decision
  // Attribute is the gate: under its lock, the first accepted decision sets it and every later
  // one sees it and is rejected.

  public decideAsManager(context: Context, input: DecisionInput): RPCResult<DecisionOutcome> {
    if (input.decision !== "APPROVE" && input.decision !== "REJECT") {
      return { output: { accepted: false, reason: "INVALID_DECISION", message: "The decision must be APPROVE or REJECT." } };
    }
    if (claimStatus.get(context) === undefined) {
      return { output: { accepted: false, reason: "NOT_YOUR_TURN", message: "The claim is not ready for decisions yet." } };
    }
    if (acceptedDecision.get(context) !== undefined) {
      return { output: { accepted: false, reason: "ALREADY_DECIDED", message: "Another decision was already accepted for this claim." } };
    }
    if (claimStatus.get(context) !== "AWAITING_MANAGER") {
      return { output: { accepted: false, reason: "NOT_YOUR_TURN", message: "The claim is no longer waiting for the manager." } };
    }
    if (input.approverId !== claim.get(context)?.managerId) {
      return { output: { accepted: false, reason: "WRONG_APPROVER", message: "Only the employee's manager may decide at this stage." } };
    }
    const decision: Decision = { role: "MANAGER", decidedBy: input.approverId, decision: input.decision, comment: input.comment };
    acceptedDecision.set(context, decision);
    managerDecisions.publish(context, decision);
    return { output: { accepted: true, message: "Decision accepted." } };
  }

  public decideAsFinanceDirector(context: Context, input: DecisionInput): RPCResult<DecisionOutcome> {
    if (input.decision !== "APPROVE" && input.decision !== "REJECT") {
      return { output: { accepted: false, reason: "INVALID_DECISION", message: "The decision must be APPROVE or REJECT." } };
    }
    if (acceptedDecision.get(context) !== undefined) {
      return { output: { accepted: false, reason: "ALREADY_DECIDED", message: "Another decision was already accepted for this claim." } };
    }
    if (claimStatus.get(context) !== "AWAITING_FINANCE_DIRECTOR") {
      return { output: { accepted: false, reason: "NOT_YOUR_TURN", message: "The claim is not waiting for the finance director." } };
    }
    if (input.approverId !== pendingApproverId.get(context)) {
      return { output: { accepted: false, reason: "WRONG_APPROVER", message: "Only the finance director may decide at this stage." } };
    }
    const decision: Decision = { role: "FINANCE_DIRECTOR", decidedBy: input.approverId, decision: input.decision, comment: input.comment };
    acceptedDecision.set(context, decision);
    financeDirectorDecisions.publish(context, decision);
    return { output: { accepted: true, message: "Decision accepted." } };
  }

  public requestPaymentRetry(context: Context): RPCResult<RetryOutcome> {
    if (paymentIssue.get(context) === undefined) {
      return { output: { accepted: false, message: "No payment problem is waiting for a retry." } };
    }
    paymentIssue.delete(context);
    paymentRetries.publish(context, "retry");
    return { output: { accepted: true, message: "Payment retry requested." } };
  }

  // dex:field attribute-key:claim-status value-type:string editable:false description:"Status" ui-slot:status
  // dex:field attribute-key:payment-number value-type:string editable:false description:"Payroll payment number"
  public getDexSummary(context: Context): RPCResult<Record<string, unknown>> {
    return { output: { "claim-status": claimStatus.get(context) ?? null, "payment-number": paymentNumber.get(context) ?? null } };
  }

  // dex:field attribute-key:claim-status value-type:string editable:false description:"Status" ui-slot:status
  // dex:field attribute-key:pending-approver-id value-type:string editable:false description:"Who has to decide"
  // dex:field attribute-key:payment-number value-type:string editable:false description:"Payroll payment number"
  // dex:field attribute-key:payment-issue value-type:string editable:false description:"Payment problem"
  public getDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "claim-status": claimStatus.get(context) ?? null,
        "pending-approver-id": pendingApproverId.get(context) ?? null,
        "payment-number": paymentNumber.get(context) ?? null,
        "payment-issue": paymentIssue.get(context) ?? null,
      },
    };
  }
}


// dex:input field-name:approverId value-type:string source:user required:true description:"Your employee ID"
// dex:input field-name:decision value-type:string source:user required:true description:"APPROVE or REJECT"
// dex:input field-name:comment value-type:string source:user required:false description:"Optional comment"
declareRPCMethod(ExpenseClaimFlow, "decideAsManager", {
  inputCodec: jsonCodec<DecisionInput>(),
  outputCodec: jsonCodec<DecisionOutcome>(),
  lockAttributes: [claimStatus.lock(), acceptedDecision.lock(), pendingApproverId.lock()],
  action: new Action({
    label: "Decide as manager",
    requiredPermission: "claim.decide-as-manager",
    condition: whenAttributeMatches(claimStatus, AttributeMatch.equalTo("AWAITING_MANAGER")),
  }),
});
// dex:input field-name:approverId value-type:string source:user required:true description:"Your employee ID"
// dex:input field-name:decision value-type:string source:user required:true description:"APPROVE or REJECT"
// dex:input field-name:comment value-type:string source:user required:false description:"Optional comment"
declareRPCMethod(ExpenseClaimFlow, "decideAsFinanceDirector", {
  inputCodec: jsonCodec<DecisionInput>(),
  outputCodec: jsonCodec<DecisionOutcome>(),
  lockAttributes: [claimStatus.lock(), acceptedDecision.lock(), pendingApproverId.lock()],
  action: new Action({
    label: "Decide as finance director",
    requiredPermission: "claim.decide-as-finance-director",
    condition: whenAttributeMatches(claimStatus, AttributeMatch.equalTo("AWAITING_FINANCE_DIRECTOR")),
  }),
});
declareRPCMethod(ExpenseClaimFlow, "requestPaymentRetry", {
  outputCodec: jsonCodec<RetryOutcome>(),
  lockAttributes: [paymentIssue.lock()],
});
declareRPCMethod(ExpenseClaimFlow, "getDexSummary", { outputCodec: jsonCodec<Record<string, unknown>>() });
declareRPCMethod(ExpenseClaimFlow, "getDexDisplay", { outputCodec: jsonCodec<Record<string, unknown>>() });

export const claimState = { claim, claimStatus, pendingApproverId, acceptedDecision, paymentNumber, paymentIssue };
