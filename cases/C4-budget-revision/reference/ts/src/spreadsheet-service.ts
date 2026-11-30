/** Fake approval and spreadsheet services with fixed results; test flags drive failures. */

export interface AdjustmentTestFlags {
  readonly failOpenDraft?: boolean;
  readonly obsolete?: boolean;
  readonly failSave?: boolean;
}

export interface BudgetAdjustment extends AdjustmentTestFlags {
  readonly department: string;
  readonly amountUsd: number;
}

export type ComputeResult = { readonly obsolete: true } | { readonly obsolete: false; readonly revisedTotalUsd: number };

export class FakeApprovalService {
  /** Checks one department's adjustment; it always passes. */
  public checkAdjustment(adjustment: BudgetAdjustment): void {
    console.log(`approval check passed for ${adjustment.department}`);
  }
}

export class FakeSpreadsheetService {
  public openRevisionDraft(adjustment: BudgetAdjustment): string {
    if (adjustment.failOpenDraft) {
      throw new Error(`could not open a draft for ${adjustment.department}`);
    }
    return `draft-${adjustment.department}`;
  }

  public computeRevisedFigures(adjustment: BudgetAdjustment): ComputeResult {
    if (adjustment.obsolete) {
      return { obsolete: true };
    }
    return { obsolete: false, revisedTotalUsd: 1_000_000 + adjustment.amountUsd };
  }

  public saveRevisedSheet(adjustment: BudgetAdjustment): void {
    if (adjustment.failSave) {
      throw new Error(`could not save the sheet for ${adjustment.department}`);
    }
  }
}
