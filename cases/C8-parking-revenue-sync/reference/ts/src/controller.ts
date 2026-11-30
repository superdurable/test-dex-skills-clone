/** A minimal controller: start an agreement, send every operator action, and read its status. */

import { Client, FlowAlreadyStartedError, Registry, openBlobCache } from "@superdurable/dex";

import {
  ParkingRevenueSyncFlow,
  failedExportDecisionOptions,
  type SyncAgreement,
  type SyncStatus,
} from "./parking-revenue-sync-flow.js";
import { FakeParkingMeterService, FakeTreasuryLedger } from "./parking-services.js";

export class ParkingRevenueSyncController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ParkingRevenueSyncFlow,
  ) {}

  /** Starts one run per agreement; starting the same agreement again starts nothing new. */
  public async startAgreement(agreement: SyncAgreement): Promise<string> {
    const flowId = agreementFlowId(agreement.agreementId);
    try {
      await this.client.startFlow(this.flow, flowId, agreement);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  public async exportNow(agreementId: string): Promise<void> {
    await this.client.invokeRPC(this.flow.exportNow, agreementFlowId(agreementId));
  }

  public async skipNextExport(agreementId: string): Promise<void> {
    await this.client.invokeRPC(this.flow.skipNextExport, agreementFlowId(agreementId));
  }

  /** Returns false when that export does not wait for a decision. */
  public async retryFailedExport(agreementId: string, exportNumber: number): Promise<boolean> {
    return this.client.invokeRPCWithOptions(
      this.flow.retryFailedExport,
      agreementFlowId(agreementId),
      exportNumber,
      failedExportDecisionOptions(exportNumber),
    );
  }

  /** Returns false when that export does not wait for a decision. */
  public async skipFailedExport(agreementId: string, exportNumber: number): Promise<boolean> {
    return this.client.invokeRPCWithOptions(
      this.flow.skipFailedExport,
      agreementFlowId(agreementId),
      exportNumber,
      failedExportDecisionOptions(exportNumber),
    );
  }

  public async readSyncStatus(agreementId: string): Promise<SyncStatus> {
    return this.client.invokeRPC(this.flow.getSyncStatus, agreementFlowId(agreementId));
  }
}

export function agreementFlowId(agreementId: string): string {
  return `parking-sync-${agreementId}`;
}

export function newParkingRevenueSyncController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): ParkingRevenueSyncController {
  const flow = new ParkingRevenueSyncFlow(new FakeParkingMeterService(), new FakeTreasuryLedger());
  const cache = openBlobCache({ directory: ".dex-blob-cache/parking-revenue-sync", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new ParkingRevenueSyncController(client, flow);
}

/** Example session: start, run now, skip, decide failed exports, and read the status. */
export async function runParkingRevenueSyncDemo(controller: ParkingRevenueSyncController): Promise<SyncStatus> {
  const agreementId = "city-meters-2027";
  await controller.startAgreement({ agreementId, exportCount: 360 });
  await controller.exportNow(agreementId);
  await controller.skipNextExport(agreementId);
  await controller.retryFailedExport(agreementId, 12);
  await controller.skipFailedExport(agreementId, 15);
  return controller.readSyncStatus(agreementId);
}
