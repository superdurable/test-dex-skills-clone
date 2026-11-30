import {
  Attribute, Channel, ExecuteFailure, Timer, Wait, StepList, StepRef, deadEnd, goTo, jsonCodec, stringCodec, rpc,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { PayrollClient } from "./payroll.js";

export const AUTO_APPROVAL_LIMIT_USD = 500;
/** Time the manager has before the claim moves to the finance director. */
export const MANAGER_DEADLINE_MS = Number(process.env.EXPENSE_ESCALATION_MS ?? 3 * 24 * 60 * 60 * 1000);

export type Role = "manager" | "finance-director";

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export interface Decision {
  readonly by: Role | "auto";
  readonly approved: boolean;
  readonly comment?: string;
  readonly actor?: string;
}

/** Decision record owned by the Flow; every change to it happens under one lock. */
export interface ClaimRecord extends Claim {
  readonly stage: "submitted" | "manager" | "finance-director" | "decided";
  readonly decision?: Decision;
}

export interface DecisionRequest {
  readonly role: Role;
  readonly approved: boolean;
  readonly comment?: string;
  readonly actor?: string;
}

export interface DecisionResult {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly state: ClaimView;
}

export interface ClaimView extends Claim {
  readonly status: "submitted" | "pending-approval" | "approved" | "rejected" | "paid";
  /** Who has to decide now; null when nobody has to. */
  readonly pendingDecider: Role | null;
  readonly decision?: Decision;
  readonly paymentNumber?: string;
  readonly paymentError?: string;
}

export function viewOf(record: ClaimRecord, paymentNumber?: string, paymentError?: string): ClaimView {
  const base = {
    claimNumber: record.claimNumber, employee: record.employee, manager: record.manager,
    amountUsd: record.amountUsd, description: record.description,
  };
  if (record.stage === "decided") {
    const status = paymentNumber ? "paid" : record.decision?.approved ? "approved" : "rejected";
    return { ...base, status, pendingDecider: null, decision: record.decision, paymentNumber, paymentError };
  }
  if (record.stage === "submitted") return { ...base, status: "submitted", pendingDecider: null };
  return { ...base, status: "pending-approval", pendingDecider: record.stage };
}

const claimAttribute = new Attribute<ClaimRecord>("claim", jsonCodec<ClaimRecord>());
const paymentNumberAttribute = new Attribute("payment-number", stringCodec);
const paymentErrorAttribute = new Attribute("payment-error", stringCodec);
const managerDecisions = new Channel("manager-decisions", stringCodec);
const directorDecisions = new Channel("finance-director-decisions", stringCodec);
const claimCodec = jsonCodec<Claim>();

export function initialRecord(claim: Claim): ClaimRecord {
  return { ...claim, stage: "submitted" };
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Approves claims of 500 USD or less automatically and sends larger claims to the manager."
class RouteClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "RouteClaim"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [claimAttribute.lock()] }; }
  public execute(context: Context, claim: Claim): StepDecision {
    const record = claimAttribute.get(context) ?? initialRecord(claim);
    if (claim.amountUsd <= AUTO_APPROVAL_LIMIT_USD) {
      claimAttribute.set(context, { ...record, stage: "decided", decision: { by: "auto", approved: true } });
      return goTo(new StepRef("Reimburse"), claim);
    }
    claimAttribute.set(context, { ...record, stage: "manager" });
    return goTo(new StepRef("AwaitManagerDecision"), claim);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits for the manager's decision for 3 days, then moves the claim to the finance director."
class AwaitManagerDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "AwaitManagerDecision"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [claimAttribute.lock()] }; }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.anyOf(managerDecisions.forOne(), Timer.byDuration(MANAGER_DEADLINE_MS, "manager-deadline"));
  }
  public execute(context: Context, claim: Claim): StepDecision {
    const record = claimAttribute.get(context);
    // A decision accepted by the RPC always counts, even when the Timer won the race to this Step.
    if (record?.stage === "decided") {
      return record.decision?.approved ? goTo(new StepRef("Reimburse"), claim) : deadEnd();
    }
    if (context.hasTimerFired() && record) {
      claimAttribute.set(context, { ...record, stage: "finance-director" });
      return goTo(new StepRef("AwaitFinanceDirectorDecision"), claim);
    }
    return goTo(new StepRef("AwaitManagerDecision"), claim);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "AwaitFinanceDirectorDecision"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [claimAttribute.lock()] }; }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(directorDecisions.forOne());
  }
  public execute(context: Context, claim: Claim): StepDecision {
    const record = claimAttribute.get(context);
    if (record?.stage === "decided") {
      return record.decision?.approved ? goTo(new StepRef("Reimburse"), claim) : deadEnd();
    }
    return goTo(new StepRef("AwaitFinanceDirectorDecision"), claim);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Pays the approved claim through payroll with a fixed reference so it is paid exactly once."
class Reimburse implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly payroll: PayrollClient) {}
  public getStepType(): string { return "Reimburse"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      heartbeatTimeoutMs: 120_000,
      // Payroll can be down for hours; keep retrying for a month before giving up.
      executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 60_000, totalDurationMs: 30 * 24 * 60 * 60 * 1000 },
      executeFailure: ExecuteFailure.proceedTo(RecordPaymentFailure),
    };
  }
  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    const paymentNumber = await this.payroll.pay(
      {
        // Same for every retry and overlapping attempt; the payroll service deduplicates on it.
        reference: `expense-claim-${claim.claimNumber}`,
        claimNumber: claim.claimNumber,
        employee: claim.employee,
        amountUsd: claim.amountUsd,
      },
      context.cancellationSignal,
    );
    paymentNumberAttribute.set(context, paymentNumber);
    return deadEnd();
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Records that payroll never accepted the payment so finance can follow up."
class RecordPaymentFailure implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "RecordPaymentFailure"; }
  public execute(context: Context, _claim: Claim): StepDecision {
    paymentErrorAttribute.set(context, context.recoveryError?.detail ?? "payment failed");
    return deadEnd();
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly routeClaim = new RouteClaim();
  private readonly awaitManager = new AwaitManagerDecision();
  private readonly awaitDirector = new AwaitFinanceDirectorDecision();
  private readonly reimburse: Reimburse;
  private readonly recordFailure = new RecordPaymentFailure();

  public constructor(payroll: PayrollClient) {
    this.reimburse = new Reimburse(payroll);
  }

  public getFlowType(): string { return "ExpenseClaimFlow"; }

  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.routeClaim).otherSteps(
      this.awaitManager, this.awaitDirector, this.reimburse, this.recordFailure,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimAttribute, paymentNumberAttribute, paymentErrorAttribute],
      channels: [managerDecisions, directorDecisions],
    };
  }

  /**
   * Records one decision. The lock makes concurrent decisions take turns: the first one
   * moves the claim to "decided" and every later one is answered "not accepted".
   */
  @rpc({
    inputCodec: jsonCodec<DecisionRequest>(),
    outputCodec: jsonCodec<DecisionResult>(),
    lockAttributes: [claimAttribute.lock()],
  })
  public decideClaim(context: Context, request: DecisionRequest): RPCResult<DecisionResult> {
    const record = claimAttribute.get(context);
    const payment = paymentNumberAttribute.get(context) || undefined;
    if (!record) return { output: { accepted: false, reason: "claim not found", state: undefined as never } };
    const reject = (reason: string): RPCResult<DecisionResult> => ({
      output: { accepted: false, reason, state: viewOf(record, payment) },
    });
    if (record.stage === "decided") return reject("claim already decided");
    if (record.stage === "submitted") return reject("claim is not open for decisions yet");
    if (record.stage !== request.role) {
      return reject(record.stage === "finance-director"
        ? "claim moved to the finance director; only their decision counts"
        : "claim is waiting for the manager");
    }
    if (request.role === "manager" && request.actor !== undefined && request.actor !== record.manager) {
      return reject(`${request.actor} is not the manager of this claim`);
    }
    const decision: Decision = {
      by: request.role, approved: request.approved, comment: request.comment, actor: request.actor,
    };
    const updated: ClaimRecord = { ...record, stage: "decided", decision };
    claimAttribute.set(context, updated);
    (request.role === "manager" ? managerDecisions : directorDecisions).publish(context, request.approved ? "approved" : "rejected");
    return { output: { accepted: true, state: viewOf(updated) } };
  }
}

export const claimAttributes = { claimAttribute, paymentNumberAttribute, paymentErrorAttribute };
