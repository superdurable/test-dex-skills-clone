import { jsonCodec } from "@superdurable/dex";
import type { RoundInput } from "./budget-round.js";

// Leave one of the default 1,000 active Dex Steps for the spreadsheet consumer.
export const maxDepartments = 999;

export type Adjustment = RoundInput["adjustments"][number];

export function parseRound(value: unknown): RoundInput {
  if (typeof value !== "object" || value === null || !("adjustments" in value)
      || !Array.isArray(value.adjustments)) {
    throw new TypeError("Expected an object with an adjustments array");
  }
  if (value.adjustments.length > maxDepartments) {
    throw new RangeError(`A round supports up to ${maxDepartments} departments`);
  }

  const departments = new Set<string>();
  const adjustments = value.adjustments.map((item: unknown, index: number): Adjustment => {
    if (typeof item !== "object" || item === null
        || !("department" in item) || typeof item.department !== "string"
        || !item.department.trim()
        || !("amount_usd" in item) || typeof item.amount_usd !== "number"
        || !Number.isFinite(item.amount_usd)) {
      throw new TypeError(`Adjustment ${index + 1} needs a department and a finite amount_usd`);
    }
    if (departments.has(item.department)) {
      throw new TypeError(`Duplicate department: ${item.department}`);
    }
    departments.add(item.department);
    return { department: item.department, amount_usd: item.amount_usd };
  });
  return { adjustments };
}

export const roundInputCodec = jsonCodec({ typeName: "BudgetRoundInput", decode: parseRound });

export type ApplyStage = "open" | "compute" | "save";
export type Outcome = "saved" | "failed" | "withdrawn";
export interface DepartmentProgress {
  readonly department: string;
  readonly status: "pending" | "applying" | Outcome;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly stage?: ApplyStage;
  readonly failedStage?: "approval" | ApplyStage;
}

export interface RoundState {
  readonly status: "running" | "completed";
  readonly departments: readonly DepartmentProgress[];
}

export const roundStateCodec = jsonCodec<RoundState>({ typeName: "BudgetRoundState" });
