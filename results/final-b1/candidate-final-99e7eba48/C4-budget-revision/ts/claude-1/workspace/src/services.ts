// External services used by the budget revision round, and fixed-result fakes for them.
// The Flow only sees these interfaces; real clients can replace the fakes at wiring time.

import type { Adjustment } from "./budget-revision-round-flow.js";

export type { Adjustment };

export interface ApprovalResult {
  readonly approved: boolean;
  readonly reason?: string;
}

export interface ApprovalService {
  /** Can take hours. `idempotencyKey` is stable across retries. */
  checkAdjustment(adjustment: Adjustment, idempotencyKey: string, signal: AbortSignal): Promise<ApprovalResult>;
}

export type ComputeResult =
  | { readonly status: "computed"; readonly revisedBalanceCents: number }
  | { readonly status: "obsolete" };

export interface SpreadsheetService {
  openDraft(adjustment: Adjustment, idempotencyKey: string, signal: AbortSignal): Promise<{ readonly draftId: string }>;
  /** Slow call, can take minutes. */
  computeRevision(draftId: string, adjustment: Adjustment, signal: AbortSignal): Promise<ComputeResult>;
  saveSheet(
    draftId: string,
    adjustment: Adjustment,
    revisedBalanceCents: number,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<{ readonly sheetVersion: string }>;
}

const FIXED_BALANCE_CENTS = 100_000_000;

/** Fake approval service: every adjustment passes. */
export const fakeApprovalService: ApprovalService = {
  async checkAdjustment() {
    return { approved: true };
  },
};

/** Fake spreadsheet service with fixed results, driven only by the adjustment's test flags. */
export const fakeSpreadsheetService: SpreadsheetService = {
  async openDraft(adjustment, idempotencyKey) {
    if (adjustment.failOpenDraft) {
      throw new Error("spreadsheet service could not open the revision draft");
    }
    return { draftId: `draft-${idempotencyKey}` };
  },
  async computeRevision(_draftId, adjustment) {
    if (adjustment.obsolete) {
      return { status: "obsolete" };
    }
    return { status: "computed", revisedBalanceCents: FIXED_BALANCE_CENTS + adjustment.amountCents };
  },
  async saveSheet(_draftId, adjustment, _revisedBalanceCents, idempotencyKey) {
    if (adjustment.failSave) {
      throw new Error("spreadsheet service could not save the revised sheet");
    }
    return { sheetVersion: `sheet-${idempotencyKey}` };
  },
};
