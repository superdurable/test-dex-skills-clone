import { randomUUID } from "node:crypto";
import {
  FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, StopType,
} from "@superdurable/dex";
import type { App } from "./app.js";
import { ACCOUNTS, accountFlowId, accountFor, submissionFlowId, type Document, type TranslationRequest } from "./common.js";
import { translationError, translationRequest, translationStatus, vendorJobId } from "./translation-flow.js";
import type { AccountState } from "./account-flow.js";

export interface AccountView {
  readonly account: string;
  /** "open", "closing" (closed, translations still running), "closed" (closed, documents wait), "shut down". */
  readonly state: string;
  readonly waiting: number;
  readonly running: number;
}

export interface TranslationView {
  readonly number: string;
  /** "queued" (not started yet) or the translation job's status: running, completed, failed, cancelled, ... */
  readonly status: string;
  readonly account?: string;
  readonly vendorJobId?: string;
  readonly error?: string;
}

export class NotFound extends Error {}
export class Conflict extends Error {}

/** The user actions and state reads of the translation service. */
export class TranslationController {
  public constructor(private readonly app: App) {}

  /** Gives the customer a submission number at once; delivery to the account is durable and automatic. */
  public async submit(document: Document): Promise<{ submissionNumber: string; account: string }> {
    for (const key of ["customerId", "documentName", "targetLanguage"] as const) {
      if (typeof document[key] !== "string" || document[key] === "") throw new TypeError(`${key} is required`);
    }
    const number = `S-${randomUUID()}`;
    const request: TranslationRequest = { ...document, number, account: accountFor(document.customerId), generation: 0 };
    await this.startSubmission(request);
    return { submissionNumber: number, account: request.account };
  }

  /** Operations: close the account's intake. Running translations finish, then it shuts down. */
  public async closeAccount(account: string): Promise<string> {
    if (!(ACCOUNTS as readonly string[]).includes(account)) throw new NotFound(`unknown account ${account}`);
    try {
      return await this.app.client.invokeRPC(this.app.flows.account.closeIntake, accountFlowId(account));
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) return "already shut down";
      throw error;
    }
  }

  public async accounts(): Promise<AccountView[]> {
    return Promise.all(ACCOUNTS.map((account) => this.account(account)));
  }

  public async account(account: string): Promise<AccountView> {
    const flowId = accountFlowId(account);
    const shutDown: AccountView = { account, state: "shut down", waiting: 0, running: 0 };
    try {
      const info = await this.app.client.describeFlow(flowId);
      if (info.status !== "running") return shutDown;
      const s: AccountState = await this.app.client.invokeRPC(this.app.flows.account.getAccountState, flowId);
      const state = !s.closed ? "open" : s.running > 0 ? "closing" : "closed";
      return { account, state, waiting: s.waiting, running: s.running };
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) return shutDown;
      throw error;
    }
  }

  public async translation(number: string): Promise<TranslationView> {
    try {
      const info = await this.app.client.describeFlow(number);
      const [request, status, job, error] = await this.app.client.getAttributes(
        number, translationRequest, translationStatus, vendorJobId, translationError,
      );
      return {
        number, status: info.status === "running" ? "running" : (status ?? info.status),
        account: request?.account, vendorJobId: job, error,
      };
    } catch (error: unknown) {
      if (!(error instanceof FlowNotFoundError)) throw error;
    }
    // No translation job yet: it may still wait for its account.
    for (let generation = 0; generation < 50; generation++) {
      try {
        await this.app.client.describeFlow(submissionFlowId(number, generation));
        return { number, status: "queued" };
      } catch (error: unknown) {
        if (error instanceof FlowNotFoundError) { if (generation > 0) break; continue; }
        throw error;
      }
    }
    throw new NotFound(`unknown translation ${number}`);
  }

  /** Stops a started translation by its number. */
  public async stopTranslation(number: string): Promise<void> {
    try {
      await this.app.client.stopFlow(number, { type: StopType.CANCEL, reason: "stopped by operator" });
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) throw new NotFound(`no started translation ${number}`);
      if (error instanceof FlowNotActiveOrNotFoundError) throw new Conflict(`translation ${number} is not running`);
      throw error;
    }
  }

  /** Retries a failed, cancelled or terminated translation: it queues at its account again. */
  public async retryTranslation(number: string): Promise<{ generation: number }> {
    let info;
    try {
      info = await this.app.client.describeFlow(number);
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) throw new NotFound(`no started translation ${number}`);
      throw error;
    }
    if (info.status === "running" || info.status === "completed") {
      throw new Conflict(`translation ${number} is ${info.status}; only a failed one can be retried`);
    }
    const [request] = await this.app.client.getAttributes(number, translationRequest);
    if (!request) throw new Conflict(`translation ${number} has no recorded request`);
    const retry: TranslationRequest = { ...request, generation: request.generation + 1 };
    await this.startSubmission(retry);
    return { generation: retry.generation };
  }

  private async startSubmission(request: TranslationRequest): Promise<void> {
    try {
      await this.app.client.startFlow(
        this.app.flows.submission, submissionFlowId(request.number, request.generation), request,
        { requestId: `submit-${request.number}-${request.generation}`, ignoreAlreadyStarted: true },
      );
    } catch (error: unknown) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
  }
}
