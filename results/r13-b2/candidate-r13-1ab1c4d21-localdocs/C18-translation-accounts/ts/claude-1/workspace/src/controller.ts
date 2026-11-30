import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy,
  InitialAttribute, StopType, Worker, openBlobCache,
  type FlowInfo,
} from "@superdurable/dex";
import { ACCOUNT_COUNT, accountFlowId, submissionFlowId, accountIndexForCustomer, vendorAccountName, type AccountStatus, type TranslationRequest } from "./model.js";
import { buildFlows } from "./registry.js";
import { submissionRequest, submissionStage } from "./submission-flow.js";
import { translationStatus, translationVendorJob } from "./translation-flow.js";

export interface SubmitInput {
  readonly customerId: string;
  readonly documentName: string;
  readonly targetLanguage: string;
}

export interface TranslationView {
  readonly number: string;
  readonly request?: TranslationRequest;
  readonly account?: string;
  readonly submission: { readonly status: string; readonly stage?: string } | null;
  readonly translation: { readonly status: string; readonly vendorStatus?: string; readonly vendorJobId?: string } | null;
}

function notFound(error: unknown): boolean {
  return error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError;
}

async function describe(client: Client, flowId: string): Promise<FlowInfo | null> {
  try {
    return await client.describeFlow(flowId);
  } catch (error) {
    if (notFound(error)) return null;
    throw error;
  }
}

export class TranslationController {
  private flows!: ReturnType<typeof buildFlows>;
  private client!: Client;
  private worker!: Worker;
  private closeBlobCache!: () => void;

  /** Starts the Worker and the Client. `serverAddress` is the Dex server gRPC address. */
  public async start(serverAddress: string, vendorUrl: string): Promise<void> {
    this.flows = buildFlows(() => this.client, () => vendorUrl);
    const cache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "translation-blobs-")), maxBytes: 1 << 28 });
    this.closeBlobCache = () => cache.close();
    this.worker = new Worker(this.flows.registry, cache, {
      serverAddress,
      // Every running translation holds a slot for its whole call (up to 6 h): 4 x 25 plus short polls and headroom (server cap is 256).
      pull: { maxConcurrentTasks: 240, reservedRpcTasks: 30 },
    });
    this.client = new Client(this.flows.registry, cache, { serverAddress });
    try {
      await this.worker.start();
      await this.worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  public async stop(): Promise<void> {
    await this.worker?.close();
    await this.client?.close();
    this.closeBlobCache?.();
  }

  // ---- user actions ----

  /** Submit a document: returns the submission number at once; the document is offered to its account durably. */
  public async submitDocument(input: SubmitInput): Promise<{ submissionNumber: string }> {
    const number = `S-${randomUUID()}`;
    const request: TranslationRequest = { number, ...input };
    await this.startSubmission(request, `submit:${number}`);
    return { submissionNumber: number };
  }

  public async retryTranslation(number: string): Promise<{ restarted: boolean; reason?: string }> {
    const view = await this.getTranslation(number);
    if (view.request === undefined) return { restarted: false, reason: "unknown translation" };
    if (view.submission?.status === "running") return { restarted: false, reason: "submission still in progress" };
    const status = view.translation?.status;
    if (status === "running" || status === "completed") return { restarted: false, reason: `translation is ${status}` };
    await this.startSubmission(view.request, `retry:${number}:${randomUUID()}`);
    return { restarted: true };
  }

  /** Stops the translation: the running job, or the document while it still waits/gets offered. */
  public async stopTranslation(number: string): Promise<{ stopped: boolean }> {
    const view = await this.getTranslation(number);
    if (view.request === undefined) return { stopped: false };
    let stopped = false;
    if (view.submission?.status === "running") {
      const index = accountIndexForCustomer(view.request.customerId);
      try {
        await this.client.invokeRPC(this.flows.account.cancelRequest, accountFlowId(index), number);
      } catch (error) {
        if (!notFound(error) && !(error instanceof FlowClosingError)) throw error;
      }
      stopped = (await this.stopQuietly(submissionFlowId(number), "submission")) || stopped;
    }
    const translation = await describe(this.client, number);
    if (translation?.status === "running" && translation.flowType === this.flows.translation.getFlowType()) {
      stopped = (await this.stopQuietly(number, "translation")) || stopped;
    }
    return { stopped };
  }

  /** Close an account's intake: no new translation starts, running ones finish, then the account shuts down. */
  public async closeAccount(accountIndex: number): Promise<{ closing: boolean }> {
    this.checkIndex(accountIndex);
    try {
      return { closing: await this.client.invokeRPC(this.flows.account.closeIntake, accountFlowId(accountIndex)) };
    } catch (error) {
      if (notFound(error) || error instanceof FlowClosingError) return { closing: false }; // not open
      throw error;
    }
  }

  // ---- reads ----

  public async getTranslation(number: string): Promise<TranslationView> {
    const [sub, trans] = await Promise.all([this.submissionFlowInfo(number), describe(this.client, number)]);
    let request: TranslationRequest | undefined;
    let stage: string | undefined;
    if (sub !== null) {
      const [req, stg] = await this.client.getAttributes(submissionFlowId(number), submissionRequest, submissionStage);
      request = req;
      stage = stg;
    }
    const translation = trans !== null && trans.flowType === this.flows.translation.getFlowType() ? trans : null;
    let vendorStatus: string | undefined;
    let vendorJobId: string | undefined;
    if (translation !== null) {
      [vendorStatus, vendorJobId] = await this.client.getAttributes(number, translationStatus, translationVendorJob);
    }
    return {
      number,
      request,
      account: request === undefined ? undefined : vendorAccountName(accountIndexForCustomer(request.customerId)),
      submission: sub === null ? null : { status: sub.status, stage },
      translation: translation === null ? null : { status: translation.status, vendorStatus, vendorJobId },
    };
  }

  public async getAccountStatuses(): Promise<AccountStatus[]> {
    return Promise.all(Array.from({ length: ACCOUNT_COUNT }, (_, index) => this.getAccountStatus(index)));
  }

  public async getAccountStatus(accountIndex: number): Promise<AccountStatus> {
    this.checkIndex(accountIndex);
    const account = vendorAccountName(accountIndex);
    const idle: AccountStatus = { account, waiting: 0, running: 0, intakeClosed: false, active: false };
    const info = await describe(this.client, accountFlowId(accountIndex));
    if (info === null || info.status !== "running") return idle;
    try {
      const status = await this.client.invokeRPC(this.flows.account.getAccountStatus, accountFlowId(accountIndex));
      return { ...status, account, active: true };
    } catch (error) {
      if (notFound(error)) return idle;
      throw error;
    }
  }

  // ---- internals ----

  private checkIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= ACCOUNT_COUNT) throw new RangeError(`unknown account ${index}`);
  }

  private async submissionFlowInfo(number: string): Promise<FlowInfo | null> {
    return describe(this.client, submissionFlowId(number));
  }

  private async startSubmission(request: TranslationRequest, requestId: string): Promise<void> {
    try {
      await this.client.startFlow(this.flows.submission, submissionFlowId(request.number), { request, attempt: 0 }, {
        requestId,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        attributes: [InitialAttribute.of(submissionRequest, request)],
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
  }

  private async stopQuietly(flowId: string, _what: string): Promise<boolean> {
    try {
      await this.client.stopFlow(flowId, { type: StopType.CANCEL, reason: "stopped by operator" });
      return true;
    } catch (error) {
      if (notFound(error) || error instanceof FlowClosingError) return false;
      throw error;
    }
  }
}
