import { createHash } from "node:crypto";

export interface Claim {
  claim_number: string;
  employee: string;
  manager: string;
  amount_usd: number;
  description: string;
}

export interface Submission extends Claim {
  submittedAtMs: number;
  financeDirector: string;
}

export interface Decision {
  role: "manager" | "finance_director";
  actor: string;
  decision: "approve" | "reject";
  comment?: string;
}

export type Review = { kind: "escalated" } | { kind: "decided"; decision: Decision };

const threeDaysMs = 3 * 24 * 60 * 60 * 1_000;

export function claimId(claimNumber: string): string {
  return `expense-${digest(claimNumber)}`;
}

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function managerDeadline(submission: Submission): number {
  return submission.submittedAtMs + threeDaysMs;
}

export function claimView(submission: Submission, review: Review | undefined, payment: string | undefined) {
  const { submittedAtMs, financeDirector, ...claim } = submission;
  const decision = review?.kind === "decided" ? review.decision : null;
  const autoApproved = claim.amount_usd <= 500;
  const deadline = managerDeadline(submission);
  const escalated = review?.kind === "escalated" || Date.now() >= deadline;
  const status = payment !== undefined ? "paid"
    : decision?.decision === "reject" ? "rejected"
    : autoApproved || decision?.decision === "approve" ? "approved"
    : escalated ? "pending_finance_director" : "pending_manager";

  return {
    ...claim,
    status,
    awaiting: status === "pending_manager" ? { role: "manager", actor: claim.manager }
      : status === "pending_finance_director" ? { role: "finance_director", actor: financeDirector }
      : null,
    manager_deadline: autoApproved ? null : new Date(deadline).toISOString(),
    submitted_at: new Date(submittedAtMs).toISOString(),
    decision,
    payment_number: payment ?? null,
  };
}

export class InvalidInput extends Error {}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidInput("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

export function requiredText(value: unknown, field: string, limit = 200): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > limit) {
    throw new InvalidInput(`${field} must be a non-blank string of at most ${limit} characters`);
  }
  return value;
}

export function parseClaim(value: unknown): Claim {
  const body = object(value);
  const amount = body.amount_usd;
  if (typeof amount !== "number" || amount <= 0
    || !Number.isSafeInteger(Math.round(amount * 100))
    || Math.round(amount * 100) / 100 !== amount) {
    throw new InvalidInput("amount_usd must be a positive USD amount with at most two decimal places");
  }
  return {
    claim_number: requiredText(body.claim_number, "claim_number"),
    employee: requiredText(body.employee, "employee"),
    manager: requiredText(body.manager, "manager"),
    amount_usd: amount,
    description: requiredText(body.description, "description", 4_000),
  };
}

export function parseDecision(value: unknown): Decision {
  const { role, actor, decision, comment } = object(value);
  if (role !== "manager" && role !== "finance_director") {
    throw new InvalidInput("role must be manager or finance_director");
  }
  if (decision !== "approve" && decision !== "reject") {
    throw new InvalidInput("decision must be approve or reject");
  }
  if (comment !== undefined && (typeof comment !== "string" || comment.length > 4_000)) {
    throw new InvalidInput("comment must be a string of at most 4000 characters");
  }
  return { role, actor: requiredText(actor, "actor"), decision, comment };
}
