import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  IdReusePolicy,
  RpcLockConflictError,
} from "@superdurable/dex";

import {
  failedExports,
  progress,
  scheduledExports,
  type AgreementStatus,
  type OperatorDecision,
  type ParkingExportFlow,
  type RequestResult,
} from "./flow.js";

const LOCK_RETRY_ATTEMPTS = 5;
const LOCK_RETRY_DELAY_MS = 200;

export interface AgreementOverview extends AgreementStatus {
  readonly agreementId: string;
  /** "running" while exports remain; "completed" after the last export is booked or skipped. */
  readonly flowStatus: string;
}

/**
 * Minimal controller: starts a sync agreement, triggers every operator action,
 * and reads its state. One agreement = one Flow, with the agreement ID as Flow ID.
 */
export class AgreementController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ParkingExportFlow,
  ) {}

  /** Starts an agreement of `totalExports` exports. Safe to repeat for the same agreement and size. */
  public async startAgreement(agreementId: string, totalExports: number): Promise<void> {
    if (!Number.isInteger(totalExports) || totalExports < 1) {
      throw new RangeError("totalExports must be a positive integer");
    }
    try {
      await this.client.startFlow(
        this.flow,
        agreementId,
        { totalExports },
        {
          requestId: `start-${agreementId}-${totalExports}`,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.DISALLOW,
        },
      );
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        throw new Error(`agreement ${agreementId} already exists with different terms`);
      }
      throw error;
    }
  }

  /** Run the next export now; the 6-hour rhythm restarts from this moment. */
  public async exportNow(agreementId: string): Promise<RequestResult> {
    return this.withLockRetry(() => this.client.invokeRPC(this.flow.requestExportNow, agreementId));
  }

  /** Skip the next export; the 6-hour rhythm restarts from this moment. */
  public async skipNextExport(agreementId: string): Promise<RequestResult> {
    return this.withLockRetry(() => this.client.invokeRPC(this.flow.requestSkipNextExport, agreementId));
  }

  /** Retry one failed export, after the problem is fixed. */
  public retryFailedExport(agreementId: string, exportNumber: number): Promise<RequestResult> {
    return this.decide(agreementId, exportNumber, "retry");
  }

  /** Skip one failed export. */
  public skipFailedExport(agreementId: string, exportNumber: number): Promise<RequestResult> {
    return this.decide(agreementId, exportNumber, "skip");
  }

  /** Done exports and the failed exports that wait for a decision. */
  public async getAgreementState(agreementId: string): Promise<AgreementOverview> {
    const info = await this.client.describeFlow(agreementId);
    if (info.status === "running") {
      const status = await this.client.invokeRPC(this.flow.getAgreementStatus, agreementId);
      return { agreementId, flowStatus: info.status, ...status };
    }
    // A closed agreement has no failed export left; committed attributes stay readable.
    const [current, scheduled] = await this.client.getAttributes(agreementId, progress, scheduledExports);
    const booked = current?.booked ?? 0;
    const skipped = current?.skipped ?? 0;
    return {
      agreementId,
      flowStatus: info.status,
      totalExports: current?.total ?? 0,
      scheduledExports: scheduled ?? 0,
      doneExports: booked + skipped,
      bookedExports: booked,
      skippedExports: skipped,
      failedExportsAwaitingDecision: [],
    };
  }

  private async decide(agreementId: string, exportNumber: number, decision: OperatorDecision): Promise<RequestResult> {
    const instance = String(exportNumber);
    try {
      return await this.withLockRetry(() =>
        this.client.invokeRPCWithOptions(
          this.flow.decideFailedExport,
          agreementId,
          { exportNumber, decision },
          {
            lockAttributeMapInstances: [failedExports.lock(instance)],
            loadAttributeMapInstances: [failedExports.load(instance)],
          },
        ),
      );
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return { accepted: false, message: "the agreement is already closed" };
      }
      throw error;
    }
  }

  private async withLockRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (error: unknown) {
        if (!(error instanceof RpcLockConflictError) || attempt >= LOCK_RETRY_ATTEMPTS) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_DELAY_MS * attempt));
      }
    }
  }
}
