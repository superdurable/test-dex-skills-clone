import { Attribute, jsonCodec, stringCodec } from "@superdurable/dex";

export const ACCOUNT_COUNT = 4;
export const MAX_RUNNING_PER_ACCOUNT = 25;
export const MAX_WAITING_PER_ACCOUNT = 500;

export interface Document {
  readonly submissionNumber: string;
  readonly translationNumber: string;
  readonly customerId: string;
  readonly documentName: string;
  readonly targetLanguage: string;
  readonly account: string; // vendor account, e.g. ACC-1
  readonly attempt: number; // 1 for the first run, +1 per operator retry
}

export function json<T>(typeName: string) {
  return jsonCodec<T>({ typeName, decode: (v) => v as T });
}

export const documentCodec = json<Document>("Document");

export interface AccountInput {
  readonly account: string;
}
export const accountInputCodec = json<AccountInput>("AccountInput");

export interface Ledger {
  readonly closed: boolean;
  readonly live: number; // worker steps still alive
  readonly waiting: number;
  readonly running: number;
  readonly known: Record<string, "waiting" | "running">; // submission number -> state
}
export const ledgerCodec = json<Ledger>("Ledger");

export type AdmitOutcome = "accepted" | "full" | "closed";
export interface AdmitResult {
  readonly outcome: AdmitOutcome;
}
export const admitResultCodec = json<AdmitResult>("AdmitResult");

export interface CloseResult {
  readonly closing: boolean;
}
export const closeResultCodec = json<CloseResult>("CloseResult");

export interface TrackInput {
  readonly doc: Document;
  readonly delayMs: number;
}
export const trackInputCodec = json<TrackInput>("TrackInput");

// ---- naming ----
export const accountName = (index: number) => `ACC-${index + 1}`;
export const accountFlowId = (account: string) => `vendor-account-${account}`;
export const translationNumberFor = (submissionNumber: string) => `T-${submissionNumber.slice(2)}`;
export const submissionNumberFor = (translationNumber: string) => `S-${translationNumber.slice(2)}`;

// ---- shared attribute definitions (each registered in exactly one Flow) ----
export const ledgerAttr = new Attribute("ledger", ledgerCodec);

export const trStatusAttr = new Attribute("translation-status", stringCodec);
export const trVendorJobAttr = new Attribute("vendor-job-id", stringCodec);
export const trAttemptAttr = new Attribute("attempt", json<number>("Attempt"));

export const subStatusAttr = new Attribute("submission-status", stringCodec);
export const subDocAttr = new Attribute("submission-document", documentCodec);
export const subOffersAttr = new Attribute("offers", json<number>("Offers"));
export const subVendorJobAttr = new Attribute("submission-vendor-job-id", stringCodec);
