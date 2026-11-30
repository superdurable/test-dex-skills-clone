import { jsonCodec } from "@superdurable/dex";

export const AUTO_APPROVAL_LIMIT_USD = 500;
export const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60 * 1000;

export interface ExpenseClaim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  /** Amount in US dollars. */
  readonly amountUsd: number;
  readonly description: string;
}

export type Decider = "manager" | "finance-director";
export type Outcome = "approved" | "rejected";

export interface ClaimDecision {
  readonly decidedByRole: Decider | "automatic";
  readonly decidedBy: string;
  readonly outcome: Outcome;
  readonly comment?: string;
}

export type ClaimStatus =
  | "awaiting-manager"
  | "awaiting-finance-director"
  | "approved"
  | "rejected"
  | "paid";

export interface DecisionRequest {
  readonly role: Decider;
  readonly decidedBy: string;
  readonly outcome: Outcome;
  readonly comment?: string;
}

export type DecisionResult =
  | { readonly accepted: true }
  | {
      readonly accepted: false;
      readonly reason: "not-awaiting-this-role" | "not-the-claims-manager" | "invalid-request";
    };

/** What employees, managers, and the finance director read. */
export interface ClaimView {
  readonly claim: ExpenseClaim;
  readonly status: ClaimStatus;
  /** Who has to decide now; absent once decided. */
  readonly awaitingDecisionFrom?: Decider;
  readonly decision?: ClaimDecision;
  /** Present once paid. */
  readonly payrollPaymentNumber?: string;
}

export const expenseClaimCodec = jsonCodec<ExpenseClaim>({
  typeName: "ExpenseClaim",
  decode: (value) => {
    const c = value as Partial<ExpenseClaim>;
    if (
      typeof c.claimNumber !== "string" || c.claimNumber === "" ||
      typeof c.employee !== "string" || c.employee === "" ||
      typeof c.manager !== "string" || c.manager === "" ||
      typeof c.amountUsd !== "number" || !Number.isFinite(c.amountUsd) || c.amountUsd <= 0 ||
      typeof c.description !== "string"
    ) {
      throw new TypeError("invalid ExpenseClaim");
    }
    return { claimNumber: c.claimNumber, employee: c.employee, manager: c.manager, amountUsd: c.amountUsd, description: c.description };
  },
});

export const claimDecisionCodec = jsonCodec<ClaimDecision>({ typeName: "ClaimDecision" });
export const decisionRequestCodec = jsonCodec<DecisionRequest>({
  typeName: "DecisionRequest",
  decode: (value) => {
    const r = value as Partial<DecisionRequest>;
    if (
      (r.role !== "manager" && r.role !== "finance-director") ||
      typeof r.decidedBy !== "string" || r.decidedBy === "" ||
      (r.outcome !== "approved" && r.outcome !== "rejected") ||
      (r.comment !== undefined && typeof r.comment !== "string")
    ) {
      throw new TypeError("invalid DecisionRequest");
    }
    return r as DecisionRequest;
  },
});
export const decisionResultCodec = jsonCodec<DecisionResult>({ typeName: "DecisionResult" });
