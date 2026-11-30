import { jsonCodec } from "@superdurable/dex";

/** Claims above this amount (USD) need a human decision. */
export const AUTO_APPROVAL_LIMIT_USD = 500;
/** How long the manager has before the claim moves to the finance director. */
export const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60_000;

export type Decider = "manager" | "finance-director";

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export type ClaimStage =
  | "awaiting-manager-decision"
  | "awaiting-finance-director-decision"
  | "approved"
  | "rejected"
  | "paid";

export interface ClaimDecision {
  /** "automatic" for claims at or below the limit. */
  readonly decidedBy: "automatic" | Decider;
  readonly approved: boolean;
  /** Who made the decision (absent for automatic approval). */
  readonly actor?: string;
  readonly comment?: string;
}

/** The single durable record everybody reads. */
export interface ClaimStatus {
  readonly claim: Claim;
  readonly stage: ClaimStage;
  /** Who has to decide; set only while a decision is outstanding. */
  readonly pendingDecider?: Decider;
  readonly escalatedToFinanceDirector: boolean;
  readonly decision?: ClaimDecision;
  /** Set once the payroll service has paid. */
  readonly payrollPaymentNumber?: string;
}

export interface DecisionRequest {
  readonly decider: Decider;
  readonly actor: string;
  readonly approve: boolean;
  readonly comment?: string;
}

export type DecisionRejectionReason =
  | "not-the-pending-decider" // wrong role for the current stage, or already escalated
  | "not-the-claims-manager" // a manager other than the claim's manager
  | "already-decided"; // someone else's decision was accepted first

export interface DecisionOutcome {
  readonly accepted: boolean;
  readonly reason?: DecisionRejectionReason;
}

function isClaim(value: unknown): value is Claim {
  const c = value as Partial<Claim> | null;
  return (
    typeof c === "object" && c !== null &&
    typeof c.claimNumber === "string" && c.claimNumber.length > 0 &&
    typeof c.employee === "string" && typeof c.manager === "string" &&
    typeof c.amountUsd === "number" && Number.isFinite(c.amountUsd) && c.amountUsd > 0 &&
    typeof c.description === "string"
  );
}

export const claimCodec = jsonCodec<Claim>({
  typeName: "Claim",
  decode: (value) => {
    if (!isClaim(value)) {
      throw new TypeError("invalid Claim");
    }
    return value;
  },
});

export const claimStatusCodec = jsonCodec<ClaimStatus>({ typeName: "ClaimStatus" });
export const decisionRequestCodec = jsonCodec<DecisionRequest>({ typeName: "DecisionRequest" });
export const decisionOutcomeCodec = jsonCodec<DecisionOutcome>({ typeName: "DecisionOutcome" });
