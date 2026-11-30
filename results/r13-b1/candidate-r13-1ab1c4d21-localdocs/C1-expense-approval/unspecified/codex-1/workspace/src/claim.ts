import { createHash } from "node:crypto";

export interface Claim {
  claim_number: string;
  employee: string;
  manager: string;
  amount_usd: number;
  description: string;
}

export type Role = "manager" | "finance_director";

export interface Decision {
  role: Role;
  actor: string;
  outcome: "approve" | "reject";
  comment?: string;
}

export interface RecordedDecision extends Decision {
  operation_id: string;
  decided_at: string;
}

type ClaimProgress =
  | { status: "pending_manager" | "pending_finance_director" }
  | { status: "approved"; decision: RecordedDecision | null }
  | { status: "rejected"; decision: RecordedDecision }
  | { status: "paid"; decision: RecordedDecision | null; payment_number: string };

export type ClaimState = Claim & {
  submitted_at: string;
  manager_deadline: string | null;
} & ClaimProgress;

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function claimFlowId(claimNumber: string): string {
  return `expense-claim-${digest(claimNumber)}`;
}

export function decisionRole(state: ClaimState, now = Date.now()): Role | null {
  if (state.status === "pending_finance_director") return "finance_director";
  if (state.status !== "pending_manager") return null;
  if (state.manager_deadline === null) throw new Error("Manager deadline is missing");
  return now < Date.parse(state.manager_deadline) ? "manager" : "finance_director";
}

export function claimView(state: ClaimState) {
  const role = decisionRole(state);
  const status = role === "finance_director" ? "pending_finance_director" : state.status;
  const decision = "decision" in state ? state.decision : null;
  return {
    claim_number: state.claim_number,
    employee: state.employee,
    manager: state.manager,
    amount_usd: state.amount_usd,
    description: state.description,
    status,
    awaiting: role === null ? null : { role, ...(role === "manager" ? { actor: state.manager } : {}) },
    submitted_at: state.submitted_at,
    manager_deadline: state.manager_deadline,
    decision: decision && {
      role: decision.role,
      actor: decision.actor,
      outcome: decision.outcome,
      comment: decision.comment,
      decided_at: decision.decided_at,
    },
    payment_number: state.status === "paid" ? state.payment_number : null,
  };
}
