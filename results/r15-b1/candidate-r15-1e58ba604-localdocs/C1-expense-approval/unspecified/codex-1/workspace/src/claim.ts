export interface Claim {
  readonly claim_number: string;
  readonly employee: string;
  readonly manager: string;
  readonly amount_usd: number;
  readonly description: string;
}

export type DecisionSource = "manager" | "finance_director";
export type DecisionOutcome = "approve" | "reject";
export type DecisionStatus = "pending_manager" | "pending_finance_director" | "approved" | "rejected";

export interface Decision {
  readonly source: DecisionSource;
  readonly outcome: DecisionOutcome;
  readonly comment?: string;
}

export interface DecisionCommand extends Decision {
  readonly actor: string;
  readonly requestId: string;
}

export interface ClaimState {
  readonly claim: Claim;
  readonly finance_director: string;
  readonly submitted_at: string;
  readonly manager_deadline: string | null;
  readonly status: DecisionStatus;
  readonly decision: (Decision & { readonly actor: string; readonly decided_at: string }) | null;
  readonly decisionRequestId?: string;
}

export function initialClaimState(claim: Claim, financeDirector: string, now: number): ClaimState {
  const autoApproved = claim.amount_usd <= 500;
  return {
    claim,
    finance_director: financeDirector,
    submitted_at: new Date(now).toISOString(),
    manager_deadline: autoApproved ? null : new Date(now + 72 * 60 * 60 * 1000).toISOString(),
    status: autoApproved ? "approved" : "pending_manager",
    decision: null,
  };
}

// Use the stored deadline even if the escalation Step has yet to run.
export function currentStatus(state: ClaimState, now: number): DecisionStatus {
  if (state.status === "pending_manager" && now >= Date.parse(state.manager_deadline!)) {
    return "pending_finance_director";
  }
  return state.status;
}

export function claimView(state: ClaimState, paymentNumber: string | undefined, now: number) {
  const status = paymentNumber ? "paid" : currentStatus(state, now);
  const decisionBy = status === "pending_manager" ? "manager"
    : status === "pending_finance_director" ? "finance_director" : null;

  return {
    ...state.claim,
    submitted_at: state.submitted_at,
    manager_deadline: state.manager_deadline,
    status,
    decision_required_from: decisionBy,
    assigned_to: decisionBy === "manager" ? state.claim.manager
      : decisionBy === "finance_director" ? state.finance_director : null,
    decision: state.decision,
    payment_number: paymentNumber ?? null,
  };
}

export class InvalidInputError extends Error {}

function fields(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidInputError("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > maxLength || !value.isWellFormed()) {
    throw new InvalidInputError(`${name} must be a nonempty string of at most ${maxLength} characters`);
  }
  return value;
}

export function parseClaim(value: unknown): Claim {
  const input = fields(value);
  const amount = input.amount_usd;
  if (typeof amount !== "number" || amount <= 0 || !Number.isSafeInteger(Math.round(amount * 100))
    || Math.round(amount * 100) / 100 !== amount) {
    throw new InvalidInputError("amount_usd must be a positive number in whole cents");
  }
  return {
    claim_number: requiredText(input.claim_number, "claim_number", 128),
    employee: requiredText(input.employee, "employee", 128),
    manager: requiredText(input.manager, "manager", 128),
    amount_usd: amount,
    description: requiredText(input.description, "description", 4096),
  };
}

export function parseDecision(value: unknown): Decision {
  const { source, outcome, comment } = fields(value);
  if (source !== "manager" && source !== "finance_director") {
    throw new InvalidInputError("source must be manager or finance_director");
  }
  if (outcome !== "approve" && outcome !== "reject") {
    throw new InvalidInputError("outcome must be approve or reject");
  }
  if (comment !== undefined && (typeof comment !== "string" || comment.length > 4096)) {
    throw new InvalidInputError("comment must be a string of at most 4096 characters");
  }
  return { source, outcome, ...(comment !== undefined ? { comment } : {}) };
}

export function decodeDecisionCommand(value: unknown): DecisionCommand {
  const input = fields(value);
  return {
    ...parseDecision(input),
    actor: requiredText(input.actor, "actor", 128),
    requestId: requiredText(input.requestId, "requestId", 128),
  };
}
