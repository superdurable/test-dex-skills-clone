import type { Adjustment } from "./flow.js";

export type SpreadsheetStage = "open_draft" | "compute_figures" | "save_sheet";

interface ApplicationTimes {
  appliedStartedAt: string | null;
  appliedFinishedAt: string | null;
}

type TerminalOutcome =
  | { outcome: "saved"; sheetVersion: number }
  | { outcome: "withdrawn" }
  | { outcome: "failed"; failedStage: "approval" | "admission" | SpreadsheetStage; error: string };

export type Outcome = Adjustment & ApplicationTimes & TerminalOutcome;
export type Progress = Outcome | (Adjustment & ApplicationTimes & {
  outcome: "checking_approval" | "awaiting_spreadsheet" | SpreadsheetStage;
});

export interface RoundReport {
  roundStartedAt: string;
  roundFinishedAt: string;
  departments: Outcome[];
}

export function parseAdjustments(value: unknown): Adjustment[] {
  if (!Array.isArray(value) || value.length > 999) {
    throw new Error("Provide a JSON array of up to 999 adjustments.");
  }
  const departments = new Set<string>();
  return value.map((entry: unknown, index) => {
    const adjustment = entry as Partial<Adjustment> | null;
    const department = adjustment?.department;
    const amount = adjustment?.amount_usd;
    if (typeof department !== "string" || !department.trim()
      || typeof amount !== "number" || !Number.isFinite(amount)) {
      throw new Error(`Adjustment ${index + 1} requires a department and a finite amount_usd.`);
    }
    if (departments.has(department)) throw new Error(`Duplicate department: ${department}`);
    departments.add(department);
    return { department, amount_usd: amount };
  });
}

