import { randomUUID } from "node:crypto";
import {
  Client,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  Registry,
  StepExecutionId,
  StopType,
  TimerId,
  Worker,
  openBlobCache,
  type BlobCache,
} from "@superdurable/dex";
import { ACCOUNT_COUNT, DEFAULT_TASK_SLOTS, RESERVED_RPC_SLOTS, accountFlowId } from "./config.js";
import { DexRuntime } from "./runtime.js";
import { FixedVendorService, type VendorService } from "./vendor.js";
import { TranslationFlow, type TranslationRequest, failureReason, translatedDocument, translationStatus, vendorAccountNumber } from "./translation-flow.js";
import { VendorAccountFlow, intakeClosed, runningDocuments, waitingDocuments } from "./vendor-account-flow.js";

export interface ApplicationOptions {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
  readonly vendor?: VendorService;
  /** Task slots of this process. Each running translation holds one slot for its whole vendor call. */
  readonly maxConcurrentTasks?: number;
}

export interface TranslationView {
  readonly translationNumber: string;
  readonly status: string;
  readonly accountNumber: number | undefined;
  readonly translatedText: string | undefined;
  readonly failureReason: string | undefined;
  readonly flowStatus: string;
}

export interface AccountView {
  readonly accountNumber: number;
  /** "open" has a running account Flow; "closing" is shutting down; "closed" has no Flow and opens on the next document. */
  readonly state: "open" | "closing" | "closed";
  readonly waiting: number;
  readonly translating: number;
}

/** Minimal controller: starts the process, triggers every user action, reads state. */
export class TranslationController {
  private constructor(
    private readonly runtime: DexRuntime,
    private readonly worker: Worker,
    private readonly blobCache: BlobCache,
  ) {}

  public static async start(options: ApplicationOptions): Promise<TranslationController> {
    const runtime = new DexRuntime();
    const translationFlow = new TranslationFlow(runtime, options.vendor ?? new FixedVendorService());
    const accountFlow = new VendorAccountFlow(runtime);
    const registry = new Registry([translationFlow, accountFlow]);
    const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, {
      serverAddress: options.serverAddress,
      pull: { maxConcurrentTasks: options.maxConcurrentTasks ?? DEFAULT_TASK_SLOTS, reservedRpcTasks: RESERVED_RPC_SLOTS },
    });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    runtime.set(new Client(registry, blobCache, { serverAddress: options.serverAddress }), translationFlow, accountFlow);
    return new TranslationController(runtime, worker, blobCache);
  }

  /**
   * User action: submit a document. The translation is durable once this returns. The returned
   * submission number is the translation number. Repeating a call with the same key returns the same number.
   */
  public async submitDocument(request: TranslationRequest, submissionKey?: string): Promise<{ submissionNumber: string }> {
    const submissionNumber = submissionKey ?? `translation-${randomUUID()}`;
    await this.runtime.client.startFlow(this.runtime.translationFlow, submissionNumber, request, {
      requestId: submissionNumber,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
    return { submissionNumber };
  }

  /** Operator action: offer a failed translation again. */
  public async retryTranslation(translationNumber: string): Promise<void> {
    await this.runtime.client.invokeRPC(this.runtime.translationFlow.retryTranslation, translationNumber);
  }

  /** Operator action: stop a translation. Its vendor slot is reclaimed by the account's next check. */
  public async stopTranslation(translationNumber: string, reason: string): Promise<void> {
    await this.runtime.client.stopFlow(translationNumber, { type: StopType.CANCEL, reason });
  }

  /** Operator action: close the current intake of an account. Running documents finish, then it shuts down. */
  public async closeAccountIntake(accountNumber: number): Promise<{ closing: boolean }> {
    try {
      await this.runtime.client.invokeRPC(this.runtime.accountFlow.closeAccountIntake, accountFlowId(accountNumber));
      return { closing: true };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return { closing: false }; // already closed
      throw error;
    }
  }

  /** Operator action: skip the re-offer delay of a translation that waits to be offered again. */
  public async skipReofferDelay(translationNumber: string): Promise<void> {
    await this.runtime.client.skipTimer(translationNumber, StepExecutionId.of("WaitBeforeReoffer"), TimerId.byConditionId("reoffer-delay"));
  }

  /** Read: one translation by its number. */
  public async getTranslation(translationNumber: string): Promise<TranslationView> {
    const info = await this.runtime.client.describeFlow(translationNumber);
    const [status, account, text, failure] = await this.runtime.client.getAttributes(
      translationNumber,
      translationStatus,
      vendorAccountNumber,
      translatedDocument,
      failureReason,
    );
    return {
      translationNumber,
      status: status ?? "submitted",
      accountNumber: account,
      translatedText: text,
      failureReason: failure,
      flowStatus: info.status,
    };
  }

  /** Read: waiting and translating documents of every account. */
  public async getAccountViews(): Promise<AccountView[]> {
    return Promise.all(Array.from({ length: ACCOUNT_COUNT }, (_, accountNumber) => this.getAccountView(accountNumber)));
  }

  public async getAccountView(accountNumber: number): Promise<AccountView> {
    try {
      const flowId = accountFlowId(accountNumber);
      const info = await this.runtime.client.describeFlow(flowId);
      if (info.status !== "running") return { accountNumber, state: "closed", waiting: 0, translating: 0 };
      const [waiting, running, closing] = await this.runtime.client.getAttributes(flowId, waitingDocuments, runningDocuments, intakeClosed);
      return {
        accountNumber,
        state: closing ? "closing" : "open",
        waiting: waiting?.length ?? 0,
        translating: running?.length ?? 0,
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return { accountNumber, state: "closed", waiting: 0, translating: 0 };
      throw error;
    }
  }

  /** Waits for a translation to close; for tests and scripts. */
  public async waitForTranslation(translationNumber: string, timeoutMs: number): Promise<TranslationView> {
    await this.runtime.client.waitForFlow(translationNumber, timeoutMs);
    return this.getTranslation(translationNumber);
  }

  public async stop(): Promise<void> {
    await this.worker.close();
    await this.runtime.client.close();
    this.blobCache.close();
  }
}
