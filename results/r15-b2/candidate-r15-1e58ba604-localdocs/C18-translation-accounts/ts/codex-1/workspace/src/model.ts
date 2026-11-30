import { createHash } from "node:crypto";
import { Attribute, jsonCodec } from "@superdurable/dex";

export const accounts = ["account-1", "account-2", "account-3", "account-4"] as const;
export type Account = (typeof accounts)[number];
export const maxRunning = 25;
export const maxWaiting = 500;
export const controlPlaneRetry = { totalDurationMs: 30 * 24 * 60 * 60 * 1000 };
export const vendorCallMs = 6 * 60 * 60 * 1000;

export function accountFor(customerId: string): Account {
  const bucket = createHash("sha256").update(customerId).digest().readUInt32BE(0) % accounts.length;
  return accounts[bucket]!;
}

export interface Document {
  readonly customerId: string;
  readonly documentName: string;
  readonly targetLanguage: string;
}

export interface Job extends Document {
  readonly submissionNumber: string;
  readonly translationNumber: string;
  readonly account: Account;
  readonly intakeId: string;
  readonly previousRunId?: string;
}

export const jobCodec = jsonCodec<Job>({
  typeName: "TranslationRequest",
  decode(value: unknown): Job {
    if (!value || typeof value !== "object") throw new TypeError("Invalid translation request");
    const job = value as Partial<Job>;
    documentInput(job);
    if (typeof job.submissionNumber !== "string" || !job.submissionNumber ||
        typeof job.translationNumber !== "string" || !job.translationNumber ||
        typeof job.intakeId !== "string" || !job.intakeId ||
        !job.account || !accounts.includes(job.account) ||
        (job.previousRunId !== undefined && typeof job.previousRunId !== "string")) {
      throw new TypeError("Invalid translation request identity");
    }
    return job as Job;
  },
});

export function documentInput(value: unknown): Document {
  if (!value || typeof value !== "object") throw new TypeError("Expected a document object");
  const { customerId, documentName, targetLanguage } = value as Partial<Document>;
  for (const [name, field] of Object.entries({ customerId, documentName, targetLanguage })) {
    if (typeof field !== "string" || !field.trim() || field.length > 1024) {
      throw new TypeError(`${name} must be a nonempty string of at most 1024 characters`);
    }
  }
  return { customerId: customerId!, documentName: documentName!, targetLanguage: targetLanguage! };
}

export interface IntakeStatus {
  readonly status: "offering" | "deferred" | "admitted" | "dispatched" | "superseded";
  readonly reason?: "full" | "draining" | "busy";
  readonly runId?: string;
}

export const intakeJob = new Attribute("intake-job", jobCodec);

export interface VendorResult {
  readonly vendor_job_id: string;
  readonly submission_number: string;
  readonly target_language: string;
  readonly status: "translated";
}

export type VendorOutcome =
  | { readonly result: VendorResult }
  | { readonly error: string };

export interface TranslationRecord {
  readonly runId?: string;
  readonly status: "scheduled" | "translating" | "stopping" | "translated" | "failed" | "stopped";
  readonly result?: VendorResult;
  readonly error?: string;
}

