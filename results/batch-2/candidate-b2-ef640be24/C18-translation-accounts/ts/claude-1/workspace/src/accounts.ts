// Vendor account constants and the stable customer -> account mapping.

export const VENDOR_ACCOUNT_COUNT = 4;
export const MAX_RUNNING_PER_ACCOUNT = 25;
export const MAX_WAITING_PER_ACCOUNT = 500;

/** A refused or released document is offered to its account again after this business delay. */
export const REOFFER_DELAY_MS = 5 * 60_000;
/** How often an account checks that its running documents still have a live job. */
export const RECONCILE_INTERVAL_MS = 10 * 60_000;

export function accountFlowIdOf(accountNumber: number): string {
  return `vendor-account-${accountNumber}`;
}

export function allAccountFlowIds(): string[] {
  return Array.from({ length: VENDOR_ACCOUNT_COUNT }, (_, number) => accountFlowIdOf(number));
}

/**
 * All documents of one customer go to the same account (glossaries are per account).
 * FNV-1a is stable across processes and restarts, unlike a per-process hash seed.
 */
export function accountFlowIdForCustomer(customerId: string): string {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(customerId, "utf8")) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return accountFlowIdOf(hash % VENDOR_ACCOUNT_COUNT);
}
