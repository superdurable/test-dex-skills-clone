import { randomUUID, createHash } from "node:crypto";
import {
  Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, StopType,
  FlowClosingError, RpcLockConflictError, type Flow,
} from "@superdurable/dex";
import type { AccountFlow } from "./account-flow.js";
import {
  ACCOUNT_COUNT, accountFlowId, accountName, ledgerAttr, subDocAttr, subStatusAttr, subVendorJobAttr,
  submissionNumberFor, translationNumberFor, trAttemptAttr, trStatusAttr, trVendorJobAttr, type Document,
} from "./model.js";
import type { SubmissionFlow } from "./submission-flow.js";
import type { TranslationFlow } from "./translation-flow.js";

export interface SubmitRequest {
  readonly customerId: string;
  readonly documentName: string;
  readonly targetLanguage: string;
}

/** All documents of one customer always go to the same account (glossaries are per account). */
export function accountForCustomer(customerId: string): string {
  const digest = createHash("sha256").update(customerId).digest();
  return accountName(digest.readUInt32BE(0) % ACCOUNT_COUNT);
}

/** The application boundary: every user action and every read. */
export class Controller {
  public constructor(
    private readonly client: Client,
    private readonly flows: { submission: SubmissionFlow; account: AccountFlow; translation: TranslationFlow },
  ) {}

  /** Gives the customer a submission number at once; the document is then delivered durably. */
  public async submit(request: SubmitRequest): Promise<{ submissionNumber: string; translationNumber: string }> {
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();
    const submissionNumber = `S-${suffix}`;
    const translationNumber = translationNumberFor(submissionNumber);
    const doc: Document = {
      submissionNumber, translationNumber, customerId: request.customerId, documentName: request.documentName,
      targetLanguage: request.targetLanguage, account: accountForCustomer(request.customerId), attempt: 1,
    };
    await this.client.startFlow(this.flows.submission, submissionNumber, doc, {
      requestId: `submit:${submissionNumber}`,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
    return { submissionNumber, translationNumber };
  }

  public async getSubmission(submissionNumber: string) {
    try {
      const info = await this.client.describeFlow(submissionNumber);
      const [status, doc, vendorJobId] = await this.client.getAttributes(
        submissionNumber, subStatusAttr, subDocAttr, subVendorJobAttr,
      );
      return { found: true, submissionNumber, status: status ?? "queued", flowStatus: info.status, document: doc, vendorJobId };
    } catch (error) {
      if (error instanceof FlowNotFoundError) return { found: false, submissionNumber };
      throw error;
    }
  }

  /** Looks a translation up by its own number. */
  public async getTranslation(translationNumber: string) {
    const submission = await this.getSubmission(submissionNumberFor(translationNumber));
    if (!submission.found) return { found: false, translationNumber };
    let job: { flowStatus: string; status?: string; vendorJobId?: string; attempt?: number } | undefined;
    try {
      const info = await this.client.describeFlow(translationNumber);
      const [status, vendorJobId, attempt] = await this.client.getAttributes(
        translationNumber, trStatusAttr, trVendorJobAttr, trAttemptAttr,
      );
      job = { flowStatus: info.status, status, vendorJobId, attempt };
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) throw error;
    }
    return { found: true, translationNumber, submission, job };
  }

  /** Retry a translation that failed or was stopped; it goes through its account's limits again. */
  public async retryTranslation(translationNumber: string): Promise<{ retried: boolean; reason?: string }> {
    const submission = await this.getSubmission(submissionNumberFor(translationNumber));
    if (!submission.found || !("document" in submission) || !submission.document) return { retried: false, reason: "unknown translation" };
    if (submission.status !== "failed" && submission.status !== "stopped") {
      return { retried: false, reason: `translation is ${submission.status}` };
    }
    const doc: Document = { ...submission.document, attempt: submission.document.attempt + 1 };
    try {
      await this.client.startFlow(this.flows.submission, doc.submissionNumber, doc, {
        requestId: `retry:${doc.submissionNumber}:${doc.attempt}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
      });
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) return { retried: false, reason: "already running" };
      throw error;
    }
    return { retried: true };
  }

  /** Stop a translation, whether it waits in an account or is being translated. */
  public async stopTranslation(translationNumber: string): Promise<{ stopped: string[] }> {
    const stopped: string[] = [];
    // Submission first, so a waiting document never starts; then the job itself.
    for (const id of [submissionNumberFor(translationNumber), translationNumber]) {
      try {
        await this.client.stopFlow(id, { type: StopType.CANCEL, reason: "stopped by operator" });
        stopped.push(id);
      } catch (error) {
        if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowNotFoundError)) throw error;
      }
    }
    return { stopped };
  }

  /** Close an account's current intake. A no-op when the account is not open. Retries a busy lock with backoff. */
  public async closeAccount(account: string): Promise<{ closing: boolean }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.invokeRPC(this.flows.account.closeIntake, accountFlowId(account));
      } catch (error) {
        if (error instanceof RpcLockConflictError && attempt < 20) {
          await new Promise((r) => setTimeout(r, 100 + Math.random() * 200 * (attempt + 1)));
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError || error instanceof FlowClosingError) {
          return { closing: false };
        }
        throw error;
      }
    }
  }

  /** Waiting and being-translated counts for each account. */
  public async accountLoads() {
    const result = [];
    for (let i = 0; i < ACCOUNT_COUNT; i++) {
      const account = accountName(i);
      let state = "shut-down";
      let waiting = 0;
      let running = 0;
      let closing = false;
      try {
        const info = await this.client.describeFlow(accountFlowId(account));
        if (info.status === "running") {
          state = "open";
          const [ledger] = await this.client.getAttributes(accountFlowId(account), ledgerAttr);
          waiting = ledger?.waiting ?? 0;
          running = ledger?.running ?? 0;
          closing = ledger?.closed ?? false;
          if (closing) state = "closing";
        }
      } catch (error) {
        if (!(error instanceof FlowNotFoundError)) throw error;
      }
      result.push({ account, state, waiting, beingTranslated: running });
    }
    return result;
  }
}
export type { Flow };
