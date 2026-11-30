import {
  Attribute,
  Channel,
  ExecuteFailure,
  IndexType,
  StepRef,
  Timer,
  Wait,
  StepList,
  gracefulComplete,
  goTo,
  jsonCodec,
  rpc,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import {
  AUTO_APPROVAL_LIMIT_USD,
  MANAGER_DEADLINE_MS,
  claimDecisionCodec,
  decisionRequestCodec,
  decisionResultCodec,
  expenseClaimCodec,
  type ClaimDecision,
  type ClaimStatus,
  type Decider,
  type DecisionRequest,
  type DecisionResult,
  type ExpenseClaim,
} from "./claim.js";
import type { PayrollService } from "./payroll.js";

// dex:indexed-attribute attribute-key:claim-status index-key:keyword1 index-type:keyword value-type:string description:"Claim status"
const claimStatus = new Attribute("claim-status", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
const claimData = new Attribute("claim", expenseClaimCodec);
const awaitingDecisionFrom = new Attribute("awaiting-decision-from", stringCodec);
const claimDecision = new Attribute("decision", claimDecisionCodec);
const payrollPaymentNumber = new Attribute("payroll-payment-number", stringCodec);
const managerDecisions = new Channel("manager-decisions", stringCodec);
const financeDirectorDecisions = new Channel("finance-director-decisions", stringCodec);

function setStatus(context: Context, status: ClaimStatus, awaiting?: Decider): void {
  claimStatus.set(context, status);
  awaitingDecisionFrom.set(context, awaiting ?? "");
}

/** Routes by amount: auto-approve small claims, otherwise ask the manager. */
// dex:group group-id:routing group-label:"Routing"
// dex:explanation text:"Approve claims up to the limit automatically and send larger claims to the manager."
class RouteClaim implements Step<ExpenseClaim> {
  public readonly inputCodec = expenseClaimCodec;
  public getStepType(): string {
    return "RouteClaim";
  }
  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    claimData.set(context, claim);
    if (claim.amountUsd <= AUTO_APPROVAL_LIMIT_USD) {
      claimDecision.set(context, { decidedByRole: "automatic", decidedBy: "system", outcome: "approved" });
      setStatus(context, "approved");
      return goTo(new StepRef("PayClaim"), claim);
    }
    setStatus(context, "awaiting-manager", "manager");
    return goTo(AwaitManagerDecision, claim);
  }
}

/** Waits for the manager; after 3 days hands the claim to the finance director. */
// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait for the manager's decision and escalate to the finance director after three days."
class AwaitManagerDecision implements Step<ExpenseClaim> {
  public readonly inputCodec = expenseClaimCodec;
  public constructor(private readonly deadlineMs: number) {}
  public getStepType(): string {
    return "AwaitManagerDecision";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [claimStatus.lock()] };
  }
  public waitFor(): Wait {
    return Wait.anyOf(managerDecisions.forOne(), Timer.byDuration(this.deadlineMs, "manager-deadline"));
  }
  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    // The status, written under the same lock by the decision RPC, is the single truth.
    const status = claimStatus.get(context);
    if (status === "approved") return goTo(new StepRef("PayClaim"), claim);
    if (status === "rejected") return gracefulComplete("rejected");
    setStatus(context, "awaiting-finance-director", "finance-director");
    return goTo(AwaitFinanceDirectorDecision, claim);
  }
}

/** Waits for the finance director, with no deadline. */
// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait for the finance director's decision with no deadline."
class AwaitFinanceDirectorDecision implements Step<ExpenseClaim> {
  public readonly inputCodec = expenseClaimCodec;
  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }
  public waitFor(): Wait {
    return Wait.allOf(financeDirectorDecisions.forOne());
  }
  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    return claimStatus.get(context) === "approved" ? goTo(new StepRef("PayClaim"), claim) : gracefulComplete("rejected");
  }
}

/** Reimburses through payroll with a reference derived from the claim number. */
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the approved claim through payroll using a stable payment reference."
class PayClaim implements Step<ExpenseClaim> {
  public readonly inputCodec = expenseClaimCodec;
  public constructor(private readonly payroll: PayrollService) {}
  public getStepType(): string {
    return "PayClaim";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      // Payroll can be down for hours: back off up to 10 minutes between attempts for 7 days.
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 600_000, totalDurationMs: 7 * 24 * 60 * 60 * 1000 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("RetryPayment")),
      executeLockAttributes: [claimStatus.lock()],
    };
  }
  public async execute(context: AsyncContext, claim: ExpenseClaim): Promise<StepDecision> {
    // Same reference on every attempt: a retry after a timeout that already paid is one payment.
    const { paymentNumber } = await this.payroll.reimburse(
      { reference: `expense-claim-${claim.claimNumber}`, employee: claim.employee, amountUsd: claim.amountUsd },
      context.cancellationSignal,
    );
    payrollPaymentNumber.set(context, paymentNumber);
    setStatus(context, "paid");
    return gracefulComplete(paymentNumber);
  }
}

/** Runs only after a whole retry window failed; paying again with the same reference stays safe. */
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Start another payment retry window after the previous one was exhausted."
class RetryPayment implements Step<ExpenseClaim> {
  public readonly inputCodec = expenseClaimCodec;
  public getStepType(): string {
    return "RetryPayment";
  }
  public execute(_context: Context, claim: ExpenseClaim): StepDecision {
    return goTo(new StepRef("PayClaim"), claim);
  }
}

export class ExpenseClaimFlow implements Flow<ExpenseClaim> {
  private readonly routeClaim = new RouteClaim();
  private readonly awaitManager: AwaitManagerDecision;
  private readonly awaitFinanceDirector = new AwaitFinanceDirectorDecision();
  private readonly payClaim: PayClaim;
  private readonly retryPayment = new RetryPayment();

  public constructor(payroll: PayrollService, managerDeadlineMs: number = MANAGER_DEADLINE_MS) {
    this.awaitManager = new AwaitManagerDecision(managerDeadlineMs);
    this.payClaim = new PayClaim(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<ExpenseClaim> {
    return StepList.startStep(this.routeClaim).otherSteps(
      this.awaitManager,
      this.awaitFinanceDirector,
      this.payClaim,
      this.retryPayment,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimStatus, claimData, awaitingDecisionFrom, claimDecision, payrollPaymentNumber],
      channels: [managerDecisions, financeDirectorDecisions],
    };
  }

  /**
   * Records one approve/reject decision. The status lock lets exactly one decision win;
   * every other request gets `accepted: false`.
   */
  @rpc({ inputCodec: decisionRequestCodec, outputCodec: decisionResultCodec, lockAttributes: [claimStatus.lock()] })
  public decideClaim(context: Context, request: DecisionRequest): RPCResult<DecisionResult> {
    const status = claimStatus.get(context);
    const expected = request.role === "manager" ? "awaiting-manager" : "awaiting-finance-director";
    if (status !== expected) {
      return { output: { accepted: false, reason: "not-awaiting-this-role" } };
    }
    const claim = claimData.get(context);
    if (request.role === "manager" && claim?.manager !== request.decidedBy) {
      return { output: { accepted: false, reason: "not-the-claims-manager" } };
    }
    const decision: ClaimDecision = {
      decidedByRole: request.role,
      decidedBy: request.decidedBy,
      outcome: request.outcome,
      ...(request.comment === undefined ? {} : { comment: request.comment }),
    };
    claimDecision.set(context, decision);
    setStatus(context, request.outcome);
    if (request.role === "manager") {
      managerDecisions.publish(context, request.outcome);
    } else {
      financeDirectorDecisions.publish(context, request.outcome);
    }
    return { output: { accepted: true } };
  }

  @rpc({ outputCodec: jsonCodec<Record<string, unknown>>() , name: "GetDexSummary" })
  public getDexSummary(context: Context): RPCResult<Record<string, unknown>> {
    return { output: {} };
  }

  // dex:field attribute-key:claim-status value-type:string editable:false description:"Claim status"
  // dex:field attribute-key:awaiting-decision-from value-type:string editable:false description:"Who has to decide"
  // dex:field attribute-key:payroll-payment-number value-type:string editable:false description:"Payroll payment number"
  @rpc({ outputCodec: jsonCodec<Record<string, unknown>>(), name: "GetDexDisplay" })
  public getDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "claim-status": claimStatus.get(context) ?? null,
        "awaiting-decision-from": awaitingDecisionFrom.get(context) ?? null,
        "payroll-payment-number": payrollPaymentNumber.get(context) ?? null,
      },
    };
  }
}

export const claimAttributes = { claimStatus, claimData, awaitingDecisionFrom, claimDecision, payrollPaymentNumber };
