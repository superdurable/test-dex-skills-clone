/** Business limits of the vendor accounts. */
export const ACCOUNT_COUNT = 4;
export const MAX_RUNNING_PER_ACCOUNT = 25;
export const MAX_WAITING_PER_ACCOUNT = 500;

/**
 * Task slots per process. Every running translation keeps one slot for its whole vendor call, so the
 * slots must exceed ACCOUNT_COUNT * MAX_RUNNING_PER_ACCOUNT (100), plus room for admission Steps and RPCs.
 */
export const DEFAULT_TASK_SLOTS = 200;
export const RESERVED_RPC_SLOTS = 20;

/** A refused or returned document is offered to its account again after this delay. */
export const REOFFER_DELAY_MS = 60_000;
/** While an account has work, it checks that running documents are still open this often; an empty account shuts down after it. */
export const ACCOUNT_RECONCILE_MS = 60_000;
/** Pause between two checks of a vendor job inside one long Execute. */
export const VENDOR_POLL_INTERVAL_MS = 30_000;

/**
 * Account of a customer: a stable FNV-1a hash of the customer ID. All documents of one customer
 * go to the same account because glossaries live per account. Changing ACCOUNT_COUNT remaps customers.
 */
export function accountNumberForCustomer(customerId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < customerId.length; i++) {
    hash ^= customerId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % ACCOUNT_COUNT;
}

export function accountFlowId(accountNumber: number): string {
  return `vendor-account-${accountNumber}`;
}
