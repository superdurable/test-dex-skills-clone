import { Client, Registry } from "@superdurable/dex";
import { AccountFlow } from "./account-flow.js";
import { SubmissionFlow } from "./submission-flow.js";
import { TranslationFlow } from "./translation-flow.js";

export interface Timing {
  readonly vendorBaseUrl: string;
  readonly pollMs: number;
  readonly refusedRetryMs: number;
}

export function buildFlows(timing: Timing, getClient: () => Client) {
  let translation!: TranslationFlow;
  let account!: AccountFlow;
  translation = new TranslationFlow(timing.vendorBaseUrl);
  account = new AccountFlow({ getClient, getTranslationFlow: () => translation, pollMs: timing.pollMs });
  const submission = new SubmissionFlow({
    getClient,
    getAccountFlow: () => account,
    getTranslationFlow: () => translation,
    pollMs: timing.pollMs,
    refusedRetryMs: timing.refusedRetryMs,
  });
  return { translation, account, submission, registry: new Registry([translation, account, submission]) };
}
