export interface Claim {
  claim_number: string;
  employee: string;
  manager: string;
  amount_usd: number;
  description: string;
}

export type Reviewer = "manager" | "finance_director";

export interface Decision {
  role: Reviewer;
  decision: "approve" | "reject";
  comment?: string;
}

export type Review =
  | { status: "pending_manager"; deadlineMs: number }
  | { status: "pending_finance_director" }
  | { status: "approved"; decision?: Decision }
  | { status: "rejected"; decision: Decision };

export type DecisionResult =
  | { accepted: true; status: "approved" | "rejected" }
  | { accepted: false; reason: "already_decided" | "wrong_reviewer"; required_role?: Reviewer };

export class InvalidInput extends Error {}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidInput("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function nonemptyText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidInput(`${name} must be a nonempty string`);
  }
  return value;
}

export function parseClaim(value: unknown): Claim {
  const body = object(value);
  const amount = body.amount_usd;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    throw new InvalidInput("amount_usd must be a positive number");
  }
  return {
    claim_number: nonemptyText(body.claim_number, "claim_number"),
    employee: nonemptyText(body.employee, "employee"),
    manager: nonemptyText(body.manager, "manager"),
    amount_usd: amount,
    description: nonemptyText(body.description, "description"),
  };
}

export function parseDecision(value: unknown): Decision {
  const { role, decision, comment } = object(value);
  if (role !== "manager" && role !== "finance_director") {
    throw new InvalidInput("role must be manager or finance_director");
  }
  if (decision !== "approve" && decision !== "reject") {
    throw new InvalidInput("decision must be approve or reject");
  }
  if (comment !== undefined && typeof comment !== "string") {
    throw new InvalidInput("comment must be a string");
  }
  return { role, decision, comment };
}

export function requiredReviewer(review: Review, nowMs: number): Reviewer | undefined {
  switch (review.status) {
    case "pending_manager":
      return nowMs < review.deadlineMs ? "manager" : "finance_director";
    case "pending_finance_director":
      return "finance_director";
    default:
      return undefined;
  }
}
