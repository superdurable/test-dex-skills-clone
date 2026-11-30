import type { BudgetServices } from "./services.js";

const FIXED_BASE_BALANCE_CENTS = 10_000_000;

/** Fixed-result stand-ins for the approval and spreadsheet services. No network calls. */
export function createFakeServices(): BudgetServices {
  return {
    approval: {
      async checkAdjustment(adjustment) {
        if (adjustment.flags?.rejectCheck) {
          return { approved: false, reason: "approval service rejected the adjustment" };
        }
        return { approved: true };
      },
    },
    spreadsheet: {
      async openDraft(adjustment, idempotencyKey) {
        if (adjustment.flags?.failOpenDraft) {
          throw new Error("spreadsheet service could not open a draft");
        }
        return { draftId: `draft:${idempotencyKey}` };
      },
      async computeRevision(_draftId, adjustment) {
        if (adjustment.flags?.obsolete) {
          return { status: "obsolete", reason: "adjustment is obsolete" };
        }
        return { status: "computed", revisedBalanceCents: FIXED_BASE_BALANCE_CENTS + adjustment.amountCents };
      },
      async saveSheet(_draftId, _revisedBalanceCents, adjustment, idempotencyKey) {
        if (adjustment.flags?.failSave) {
          throw new Error("spreadsheet service could not save the sheet");
        }
        return { savedVersion: `version:${idempotencyKey}` };
      },
    },
  };
}
