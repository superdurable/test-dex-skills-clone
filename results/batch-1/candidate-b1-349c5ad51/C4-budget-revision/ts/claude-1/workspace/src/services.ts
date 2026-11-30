import type { Adjustment } from "./budget-revision-round-flow.js";

// Boundary to the external services. The Flow depends only on these interfaces.

export type ComputeResult =
  | { readonly status: "computed"; readonly revisedBalanceCents: number }
  | { readonly status: "obsolete"; readonly reason: string };

export interface ApprovalService {
  checkAdjustment(adjustment: Adjustment, idempotencyKey: string, signal: AbortSignal): Promise<{ approved: boolean; reason?: string }>;
}

export interface SpreadsheetService {
  openDraft(adjustment: Adjustment, idempotencyKey: string, signal: AbortSignal): Promise<{ draftId: string }>;
  computeRevision(draftId: string, adjustment: Adjustment, idempotencyKey: string, signal: AbortSignal): Promise<ComputeResult>;
  saveSheet(draftId: string, revisedBalanceCents: number, adjustment: Adjustment, idempotencyKey: string, signal: AbortSignal): Promise<{ savedVersion: string }>;
}

export interface BudgetServices {
  readonly approval: ApprovalService;
  readonly spreadsheet: SpreadsheetService;
}
