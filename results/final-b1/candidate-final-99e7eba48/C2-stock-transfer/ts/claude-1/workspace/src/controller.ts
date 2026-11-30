import { FlowNotFoundError, IdReusePolicy } from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { transferDetail, transferStatus } from "./transfer-flow.js";
import type { TransferRequest, TransferStatus, WarehouseTransferFlow } from "./transfer-flow.js";

export interface TransferState {
  readonly transferId: string;
  readonly status: TransferStatus;
  readonly detail?: string;
}

const flowIdOf = (transferId: string): string => `transfer-${transferId}`;

/** Minimal controller: the only user action is requesting a transfer; staff read its state. */
export class TransferController {
  public constructor(
    private readonly client: Client,
    private readonly flow: WarehouseTransferFlow,
  ) {}

  /** Start a transfer. Repeating the same transferId attaches to the same run. */
  public async requestTransfer(request: TransferRequest): Promise<{ transferId: string; flowId: string }> {
    const flowId = flowIdOf(request.transferId);
    await this.client.startFlow(this.flow, flowId, request, {
      requestId: `start-${request.transferId}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
    return { transferId: request.transferId, flowId };
  }

  /** in_progress | completed | refused | failed, readable at any time (also after the Flow closes). */
  public async getTransferState(transferId: string): Promise<TransferState | undefined> {
    try {
      const [status, detail] = await this.client.getAttributes(flowIdOf(transferId), transferStatus, transferDetail);
      // Accepted but the first Step has not run yet.
      return { transferId, status: (status as TransferStatus | undefined) ?? "in_progress", detail };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }
}
