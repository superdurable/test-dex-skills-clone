import { randomUUID } from "node:crypto";
import {
  FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, StopType,
} from "@superdurable/dex";
import { accountFlowIdForCustomer, allAccountFlowIds } from "./accounts.js";
import { startApplication } from "./application.js";
import { openAccount } from "./directory.js";
import {
  failureReason, translatedDocumentRef, translationAccount, translationStatus,
  type TranslationRequest,
} from "./translation-job-flow.js";
import type { AccountLoad } from "./vendor-account-flow.js";

export interface DocumentSubmission {
  readonly customerId: string;
  readonly documentRef: string;
  readonly targetLanguage: string;
}

export interface TranslationView {
  readonly translationId: string;
  readonly flowStatus: string;
  readonly status?: string;
  readonly account?: string;
  readonly translatedDocumentRef?: string;
  readonly failureReason?: string;
}

/** Minimal controller: starts the application and exposes every user action and read. */
export class TranslationController {
  private constructor(private readonly app: Awaited<ReturnType<typeof startApplication>>) {}

  public static async start(serverAddress: string, blobCacheDirectory: string): Promise<TranslationController> {
    const app = await startApplication(serverAddress, blobCacheDirectory);
    const controller = new TranslationController(app);
    // Operators see all four accounts from the start. Opening an already open account is a no-op.
    for (const accountFlowId of allAccountFlowIds()) await openAccount(app.directory, accountFlowId);
    return controller;
  }

  public stop(): Promise<void> { return this.app.stop(); }

  /** Customer: submit a document. The returned submission number is the translation number. */
  public async submitDocument(submission: DocumentSubmission): Promise<string> {
    const translationId = `translation-${randomUUID()}`;
    const request: TranslationRequest = {
      translationId,
      customerId: submission.customerId,
      accountFlowId: accountFlowIdForCustomer(submission.customerId),
      documentRef: submission.documentRef,
      targetLanguage: submission.targetLanguage,
    };
    await this.app.client.startFlow(this.app.jobFlow, translationId, request, {
      requestId: translationId,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
    return translationId;
  }

  /** Operator or customer: look a translation up by its number. */
  public async getTranslation(translationId: string): Promise<TranslationView | undefined> {
    try {
      const [flow, [status, account, translated, failure]] = await Promise.all([
        this.app.client.describeFlow(translationId),
        this.app.client.getAttributes(
          translationId, translationStatus, translationAccount, translatedDocumentRef, failureReason,
        ),
      ]);
      return {
        translationId, flowStatus: flow.status, status, account,
        translatedDocumentRef: translated, failureReason: failure,
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  /** Operator: retry a failed translation. False when it is not in a failed state. */
  public async retryTranslation(translationId: string): Promise<boolean> {
    try {
      return await this.app.client.invokeRPC(this.app.jobFlow.retryTranslation, translationId);
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) return false;
      throw error;
    }
  }

  /** Operator: stop a translation. Its account frees the slot on its next reconcile. */
  public async stopTranslation(translationId: string, reason: string): Promise<void> {
    await this.app.client.stopFlow(translationId, { type: StopType.TERMINATE, reason });
  }

  /** Operations: close an account's intake (0..3). False when it was not open. */
  public async closeAccountIntake(accountNumber: number): Promise<boolean> {
    const accountFlowId = allAccountFlowIds()[accountNumber];
    if (accountFlowId === undefined) throw new RangeError(`no vendor account ${accountNumber}`);
    try {
      return await this.app.client.invokeRPC(this.app.accountFlow.closeAccountIntake, accountFlowId);
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) return false;
      throw error;
    }
  }

  /** Operators: waiting and translating documents of every account. */
  public async getAccountLoads(): Promise<Array<{ accountFlowId: string } & AccountLoad>> {
    return Promise.all(allAccountFlowIds().map(async (accountFlowId) => {
      try {
        // A shut-down account keeps its last run for reading; only a running one is open or closing.
        const info = await this.app.client.describeFlow(accountFlowId);
        if (info.status !== "running") return { accountFlowId, intake: "closed" as const, waiting: 0, translating: 0 };
        const load = await this.app.client.invokeRPC(this.app.accountFlow.getAccountLoad, accountFlowId);
        return { accountFlowId, ...load };
      } catch (error: unknown) {
        if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowNotFoundError)) throw error;
        return { accountFlowId, intake: "closed" as const, waiting: 0, translating: 0 };
      }
    }));
  }
}

