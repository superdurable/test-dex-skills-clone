import { createHash } from "node:crypto";

const MANAGER_WINDOW_MS = 3 * 24 * 60 * 60 * 1_000;
const AUTO_APPROVAL_LIMIT_USD = 500;

export interface ClaimInput {
  claim_number: string;
  employee: string;
  manager: string;
  amount_usd: number;
  description: string;
}

export interface Claim extends ClaimInput {
  finance_director: string;
  submitted_at_ms: number;
  manager_deadline_ms: number | null;
}

export type ReviewerRole = "manager" | "finance_director";
export type DecisionValue = "approve" | "reject";

export interface Decision {
  role: ReviewerRole;
  decision: DecisionValue;
  comment?: string;
}

export interface DecisionInput extends Decision {
  actor: string;
}

export type Review =
  | { status: "pending_manager" | "pending_finance_director" }
  | {
      status: "approved" | "rejected";
      decision: { role: "automatic"; decision: "approve" } | DecisionInput;
    };

export type DecisionResult =
  | { accepted: true; status: "approved" | "rejected" }
  | { accepted: false; reason: "forbidden" | "already_decided" | "wrong_reviewer" | "claim_closed" };

export class InvalidInputError extends Error {}

export function requireObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidInputError("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

export function requireText(value: unknown, field: string, maxLength = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new InvalidInputError(`${field} must be a nonempty string of at most ${maxLength} characters.`);
  }
  return value;
}

export function parseClaim(value: unknown): ClaimInput {
  const claim = requireObject(value);
  const claimNumber = requireText(claim.claim_number, "claim_number");
  if (claimNumber === "." || claimNumber === ".." || /[\uD800-\uDFFF]/u.test(claimNumber)) {
    throw new InvalidInputError("claim_number must be usable as a URL path segment.");
  }
  const amount = claim.amount_usd;
  if (typeof amount !== "number" || amount <= 0 || amount > Number.MAX_SAFE_INTEGER / 100
      || Number(amount.toFixed(2)) !== amount) {
    throw new InvalidInputError("amount_usd must be a positive USD amount with at most two decimal places.");
  }
  return {
    claim_number: claimNumber,
    employee: requireText(claim.employee, "employee"),
    manager: requireText(claim.manager, "manager"),
    amount_usd: amount,
    description: requireText(claim.description, "description", 4000),
  };
}

export function parseDecision(value: unknown): Decision {
  const input = requireObject(value);
  if (input.role !== "manager" && input.role !== "finance_director") {
    throw new InvalidInputError("role must be manager or finance_director.");
  }
  if (input.decision !== "approve" && input.decision !== "reject") {
    throw new InvalidInputError("decision must be approve or reject.");
  }
  if (input.comment !== undefined && (typeof input.comment !== "string" || input.comment.length > 4000)) {
    throw new InvalidInputError("comment must be a string of at most 4000 characters.");
  }
  return { role: input.role, decision: input.decision, comment: input.comment };
}

export function prepareClaim(input: ClaimInput, director: string, now: number): { claim: Claim; review: Review } {
  const automaticallyApproved = input.amount_usd <= AUTO_APPROVAL_LIMIT_USD;
  return {
    claim: {
      ...input,
      finance_director: director,
      submitted_at_ms: now,
      manager_deadline_ms: automaticallyApproved ? null : now + MANAGER_WINDOW_MS,
    },
    review: automaticallyApproved
      ? { status: "approved", decision: { role: "automatic", decision: "approve" } }
      : { status: "pending_manager" },
  };
}

export function effectiveReview(claim: Claim, review: Review, now: number): Review {
  if (review.status === "pending_manager" && claim.manager_deadline_ms !== null && now >= claim.manager_deadline_ms) {
    return { status: "pending_finance_director" };
  }
  return review;
}

export function pendingReviewer(review: Review): ReviewerRole | null {
  if (review.status === "pending_manager") return "manager";
  if (review.status === "pending_finance_director") return "finance_director";
  return null;
}

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function claimFlowId(claimNumber: string): string {
  return `expense-claim-${digest(claimNumber)}`;
}
