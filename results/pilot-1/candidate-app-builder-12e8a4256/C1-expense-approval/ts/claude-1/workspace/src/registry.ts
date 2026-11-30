import { Registry } from "@superdurable/dex";
import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import type { PayrollService } from "./payroll.js";

export function createRegistry(payroll: PayrollService, managerDeadlineMs?: number): { registry: Registry; expenseClaimFlow: ExpenseClaimFlow } {
  const expenseClaimFlow = new ExpenseClaimFlow(payroll, managerDeadlineMs);
  return { registry: new Registry([expenseClaimFlow]), expenseClaimFlow };
}
