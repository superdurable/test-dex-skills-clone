import { createHash } from "node:crypto";
import { jsonCodec } from "@superdurable/dex";

export const ACCOUNTS = ["account-1", "account-2", "account-3", "account-4"] as const;
export const MAX_RUNNING = 25; // concurrent translations per vendor account
export const MAX_WAITING = 500; // waiting documents per vendor account

/** A document as a customer submits it. */
export interface Document {
  readonly customerId: string;
  readonly documentName: string;
  readonly targetLanguage: string;
}

/** A document with its numbers and routing. `generation` counts operator retries. */
export interface TranslationRequest extends Document {
  readonly number: string; // submission number == translation number == translation Flow ID
  readonly account: string;
  readonly generation: number;
}

export const requestCodec = jsonCodec<TranslationRequest>({ typeName: "TranslationRequest" });

/** All documents of one customer go to the same account (glossaries are per account). */
export function accountFor(customerId: string): string {
  const digest = createHash("sha256").update(customerId).digest();
  return ACCOUNTS[digest.readUInt32BE(0) % ACCOUNTS.length]!;
}

export const accountFlowId = (account: string) => `vendor-account-${account}`;
export const submissionFlowId = (number: string, generation: number) => `submission-${number}-${generation}`;
