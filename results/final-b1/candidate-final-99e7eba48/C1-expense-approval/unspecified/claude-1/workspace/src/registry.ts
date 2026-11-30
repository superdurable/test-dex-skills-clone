import { Registry } from "@superdurable/dex";

import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import type { PayrollService } from "./payroll.js";

/** One Registry, shared by the Worker and the Client, with every Flow instance created once. */
export function createExpenseClaimRegistry(payroll: PayrollService) {
  const expenseClaimFlow = new ExpenseClaimFlow(payroll);
  const registry = new Registry([expenseClaimFlow]);
  return { registry, expenseClaimFlow };
}
