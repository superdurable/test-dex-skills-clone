import { Registry, type Client } from "@superdurable/dex";
import { AccountFlow } from "./account-flow.js";
import { SubmissionFlow } from "./submission-flow.js";
import { TranslationFlow } from "./translation-flow.js";

export function buildFlows(getClient: () => Client, vendorUrl: () => string) {
  // eslint-disable-next-line prefer-const
  let account!: AccountFlow;
  const translation = new TranslationFlow(vendorUrl);
  const submission = new SubmissionFlow(getClient, () => account);
  account = new AccountFlow(getClient, () => translation, () => submission);
  const registry = new Registry([translation, submission, account]);
  return { registry, translation, submission, account };
}
