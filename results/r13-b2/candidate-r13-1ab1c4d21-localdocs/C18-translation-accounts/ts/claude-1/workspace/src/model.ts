import { createHash } from "node:crypto";

export interface TranslationRequest {
  readonly number: string; // submission number == translation number == Flow ID of both jobs
  readonly customerId: string;
  readonly documentName: string;
  readonly targetLanguage: string;
}

export const ACCOUNT_COUNT = 4;
export const MAX_RUNNING_PER_ACCOUNT = 25;
export const MAX_WAITING_PER_ACCOUNT = 500;
export const RETRY_OFFER_SECONDS = 15;

/** Vendor account names (the `account` field sent to the vendor service). */
export function vendorAccountName(index: number): string {
  return `account-${index}`;
}

export function accountFlowId(index: number): string {
  return `translation-account-${index}`;
}

/** All documents of one customer always map to the same account (stable hash). */
export function accountIndexForCustomer(customerId: string): number {
  const digest = createHash("sha256").update(customerId).digest();
  return digest.readUInt32BE(0) % ACCOUNT_COUNT;
}

/** A request sitting in an account's waiting list. `ticket` identifies one offer of one submission run. */
export interface QueuedRequest {
  readonly request: TranslationRequest;
  readonly ticket: string;
  readonly accountIndex: number;
}

export interface AccountStatus {
  readonly account: string;
  readonly waiting: number;
  readonly running: number;
  readonly intakeClosed: boolean;
  readonly active: boolean; // an account run exists and is open
}

/** Flow ID of the submission job; the translation job's Flow ID is the translation number itself. */
export function submissionFlowId(number: string): string {
  return `submission-${number}`;
}
