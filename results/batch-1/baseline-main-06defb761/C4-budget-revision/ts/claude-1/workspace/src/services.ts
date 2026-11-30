import type { Adjustment } from "./model.js";

/** Fake external services: fixed results, no network. */
export interface ApprovalService {
  checkAdjustment(adjustment: Adjustment, idempotencyKey: string, signal: AbortSignal): Promise<{ approved: boolean }>;
}

export interface SpreadsheetService {
  openDraft(adjustment: Adjustment, idempotencyKey: string, signal: AbortSignal): Promise<{ draftId: string }>;
  computeFigures(
    draftId: string,
    adjustment: Adjustment,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<{ obsolete: true } | { obsolete: false; revisedBalanceCents: number }>;
  saveSheet(draftId: string, adjustment: Adjustment, revisedBalanceCents: number, idempotencyKey: string, signal: AbortSignal): Promise<{ sheetVersion: string }>;
}

export const fakeApprovalService: ApprovalService = {
  async checkAdjustment() {
    return { approved: true };
  },
};

export const fakeSpreadsheetService: SpreadsheetService = {
  async openDraft(adjustment) {
    if (adjustment.flags?.failOpenDraft) {
      throw new Error(`spreadsheet: cannot open draft for ${adjustment.departmentId}`);
    }
    return { draftId: `draft-${adjustment.departmentId}` };
  },
  async computeFigures(_draftId, adjustment) {
    if (adjustment.flags?.obsolete) {
      return { obsolete: true };
    }
    return { obsolete: false, revisedBalanceCents: 1_000_000 + adjustment.amountCents };
  },
  async saveSheet(draftId, adjustment) {
    if (adjustment.flags?.failSave) {
      throw new Error(`spreadsheet: cannot save ${draftId}`);
    }
    return { sheetVersion: `sheet-after-${draftId}` };
  },
};
