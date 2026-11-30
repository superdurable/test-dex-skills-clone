import { createHash } from "node:crypto";

export const ACCOUNTS = ["account-1", "account-2", "account-3", "account-4"] as const;
export type Account = typeof ACCOUNTS[number];
export const RUNNING_LIMIT = 25;
export const WAITING_LIMIT = 500;
export const VENDOR_WINDOW_MS = 6 * 60 * 60_000;
export const RECONCILE_MS = 2_000;

export interface DocumentRequest {
  customerId: string;
  documentName: string;
  targetLanguage: string;
}

export interface SubmissionRequest extends DocumentRequest {
  account: Account;
  submissionNumber: string;
  translationNumber: string;
  previousRunId?: string;
}

export interface Ticket extends SubmissionRequest {
  ticketId: string;
  intakeRequestId: string;
  submittedAt: number;
}

export interface SubmissionState {
  request: SubmissionRequest;
  admitted: boolean;
}

export function accountFor(customerId: string): Account {
  const hash = createHash("sha256").update(customerId, "utf8").digest();
  return ACCOUNTS[hash.readUInt32BE(0) % ACCOUNTS.length];
}

export function accountFlowId(account: Account): string {
  return `vendor-${account}`;
}
