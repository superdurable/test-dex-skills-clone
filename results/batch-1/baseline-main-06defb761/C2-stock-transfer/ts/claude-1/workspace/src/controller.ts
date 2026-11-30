import {
  Client, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute,
  LongPollTimeoutError, type Registry,
} from "@superdurable/dex";
import {
  transferDetail, transferStatus, type TransferFlow, type TransferRequest, type TransferStatus,
} from "./transfer-flow.js";

export interface TransferView {
  readonly status: TransferStatus;
  readonly detail: string;
}

/** Minimal controller: start a transfer and read its state. Staff UI/HTTP would sit on top. */
export class TransferController {
  public constructor(private readonly client: Client, private readonly flow: TransferFlow) {}

  private static flowId(transferId: string): string {
    return `transfer-${transferId}`;
  }

  /** Starts the transfer. Safe to repeat for the same transferId: it attaches to the same run. */
  public async startTransfer(request: TransferRequest): Promise<"started" | "duplicate"> {
    try {
      await this.client.startFlow(this.flow, TransferController.flowId(request.transferId), request, {
        requestId: `start-${request.transferId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [
          InitialAttribute.of(transferStatus, "in_progress"),
          InitialAttribute.of(transferDetail, "checking stock"),
        ],
      });
      return "started";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return "duplicate";
      throw error;
    }
  }

  /** Current state, readable at any time (also after the transfer closed). */
  public async getTransferStatus(transferId: string): Promise<TransferView | undefined> {
    try {
      const [status, detail] = await this.client.getAttributes(
        TransferController.flowId(transferId), transferStatus, transferDetail);
      return status === undefined ? undefined : { status: status as TransferStatus, detail: detail ?? "" };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  /** Waits (bounded) until the transfer is closed; returns the final view or undefined on timeout. */
  public async waitForOutcome(transferId: string, timeoutMs: number): Promise<TransferView | undefined> {
    try {
      await this.client.waitForFlow(TransferController.flowId(transferId), timeoutMs);
    } catch (error: unknown) {
      if (error instanceof LongPollTimeoutError) return undefined;
      throw error;
    }
    return this.getTransferStatus(transferId);
  }
}

export type { Registry };
