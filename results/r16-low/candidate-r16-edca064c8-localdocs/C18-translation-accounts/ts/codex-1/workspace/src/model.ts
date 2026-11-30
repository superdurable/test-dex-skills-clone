import { createHash } from "node:crypto";
import {
  DexServiceError, FlowNotActiveOrNotFoundError, FlowNotFoundError, jsonCodec,
} from "@superdurable/dex";

export const accounts = ["account-1", "account-2", "account-3", "account-4"] as const;
export type Account = typeof accounts[number];

export interface DocumentInput {
  customer_id: string;
  document_name: string;
  target_language: string;
}

export interface TranslationOrder extends DocumentInput {
  account: Account;
  submission_number: string;
  translation_number: string;
}

export interface JobRun {
  translationNumber: string;
  runId: string;
}

export interface VendorResult {
  vendor_job_id: string;
  submission_number: string;
  target_language: string;
  status: "translated";
}

export function assignAccount(customerId: string): Account {
  const hash = createHash("sha256").update(customerId).digest();
  return accounts[hash.readUInt32BE(0) % accounts.length];
}

export const orderCodec = jsonCodec<TranslationOrder>();
export const jobRunCodec = jsonCodec<JobRun>();
const vendorDurationMs = 6 * 60 * 60_000;
export const vendorTimeoutMs = vendorDurationMs + 30_000;

export function isMissing(error: unknown): boolean {
  return error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError;
}

export function isDexError(error: unknown): boolean {
  return error instanceof DexServiceError;
}

export function pollDelay(baseMs: number): number {
  const baseSeconds = Math.ceil(baseMs / 1_000);
  return (baseSeconds + Math.floor(Math.random() * baseSeconds)) * 1_000;
}

export function sameJob(a: JobRun, b: JobRun): boolean {
  return a.runId === b.runId && a.translationNumber === b.translationNumber;
}
