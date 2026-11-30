import { jsonCodec } from "@superdurable/dex";

/** A customer document handed to the translation service. */
export interface TranslationRequest {
  /** Number the customer received at submission (`S-<id>`); its translation number is `T-<id>`. */
  readonly submissionNumber: string;
  readonly customerId: string;
  readonly documentName: string;
  readonly targetLanguage: string;
  /** Vendor account that owns this customer's glossary. */
  readonly account: string;
  /** How many times an account handed this document back (account closed); makes resubmission IDs unique. */
  readonly returns: number;
}

export const requestCodec = jsonCodec<TranslationRequest>();

export const MAX_RUNNING_PER_ACCOUNT = 25;
export const MAX_WAITING_PER_ACCOUNT = 500;

export const ACCOUNTS: readonly string[] = (process.env.VENDOR_ACCOUNTS ?? "account-1,account-2,account-3,account-4")
  .split(",")
  .map((a) => a.trim())
  .filter(Boolean);

/** Stable (FNV-1a) mapping: all documents of one customer always reach the same account. */
export function accountFor(customerId: string): string {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(customerId, "utf8")) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return ACCOUNTS[hash % ACCOUNTS.length]!;
}

export const accountFlowId = (account: string): string => `vendor-account-${account}`;

const seconds = (name: string, fallback: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
/** Pause before a refused document is offered again. */
export const OFFER_RETRY_MS = seconds("OFFER_RETRY_SECONDS", 30) * 1000;
/** How often an account slot checks whether its translation has ended. */
export const TRACK_POLL_MS = seconds("TRACK_POLL_SECONDS", 15) * 1000;

export interface AccountStats {
  readonly account: string;
  readonly state: "open" | "closing" | "closed";
  readonly waiting: number;
  readonly translating: number;
}

/** Late-bound access to the Client and Flow instances (they reference each other). */
export interface Services {
  client(): import("@superdurable/dex").Client;
  submissionFlow(): import("./submission-flow.js").SubmissionFlow;
  accountFlow(): import("./account-flow.js").AccountFlow;
  translationFlow(): import("./translation-flow.js").TranslationFlow;
}

/** Translation number (Flow ID of the translation job) that belongs to a submission number. */
export const translationNumberOf = (submissionNumber: string): string => `T-${submissionNumber.replace(/^S-/, "")}`;
