import { jsonCodec } from "@superdurable/dex";

export type Role = "manager" | "finance_director";
export type ClaimStatus = "pending_manager" | "pending_finance_director" | "approved" | "rejected" | "paid";

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export interface DecisionRecord {
  readonly source: "auto" | Role;
  readonly approved: boolean;
  readonly decidedBy?: string;
  readonly comment?: string;
}

/** The single, atomically-read view of a claim. */
export interface ClaimState {
  readonly claim: Claim;
  readonly status: ClaimStatus;
  /** Who has to decide now; absent once decided. */
  readonly awaitingDecisionFrom?: Role;
  readonly decision?: DecisionRecord;
  readonly escalated: boolean;
  readonly paymentNumber?: string;
}

export interface DecisionInput {
  readonly role: Role;
  readonly decidedBy: string;
  readonly approve: boolean;
  readonly comment?: string;
}

export interface DecisionResult {
  readonly accepted: boolean;
  readonly reason?: string;
}

export const claimCodec = jsonCodec<Claim>({
  typeName: "Claim",
  decode: (v) => {
    const c = v as Partial<Claim>;
    if (typeof c.claimNumber !== "string" || typeof c.employee !== "string" || typeof c.manager !== "string" ||
        typeof c.amountUsd !== "number" || typeof c.description !== "string") {
      throw new TypeError("invalid Claim");
    }
    return { claimNumber: c.claimNumber, employee: c.employee, manager: c.manager, amountUsd: c.amountUsd, description: c.description };
  },
});

export const claimStateCodec = jsonCodec<ClaimState>();
export const decisionInputCodec = jsonCodec<DecisionInput>();
export const decisionResultCodec = jsonCodec<DecisionResult>();

export const AUTO_APPROVE_LIMIT_USD = 500;
