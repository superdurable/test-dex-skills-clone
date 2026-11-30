import { createHash } from "node:crypto";
import { Client, FlowNotFoundError, IdReusePolicy } from "@superdurable/dex";
import type { Transfer, TransferStatus, WarehouseTransferFlow } from "./transfer-flow.ts";
import { transferStatus, failureReason } from "./transfer-flow.ts";

export interface TransferState {
  readonly transferId: string;
  /** in-progress, completed, refused or failed; "unknown" when no such transfer exists. */
  readonly status: TransferStatus | "unknown";
  readonly reason?: string;
}

/**
 * The only user action is "request a transfer". The process decides the outcome (refused, completed,
 * failed); the controller only supplies facts, starts the Flow and reads state.
 */
export class TransferController {
  public constructor(private readonly client: Client, private readonly flow: WarehouseTransferFlow) {}

  /** Starts a transfer. Repeating the same request attaches to the same run; a different request with a used ID is rejected by Dex. */
  public async requestTransfer(transfer: Transfer): Promise<{ transferId: string; runId: string }> {
    const requestId = `start-${createHash("sha256").update(JSON.stringify(transfer)).digest("hex")}`;
    const runId = await this.client.startFlow(this.flow, transfer.transferId, transfer, {
      requestId,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
    return { transferId: transfer.transferId, runId };
  }

  /** Reads committed state; works while running and after the Flow closed. */
  public async getTransferState(transferId: string): Promise<TransferState> {
    try {
      const [status, reason] = await this.client.getAttributes(transferId, transferStatus, failureReason);
      // The first Step has not committed yet: the transfer exists and is being processed.
      return { transferId, status: (status as TransferStatus | undefined) ?? "in-progress", reason };
    } catch (error) {
      if (error instanceof FlowNotFoundError) return { transferId, status: "unknown" };
      throw error;
    }
  }
}
