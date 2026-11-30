import { Client, FlowNotFoundError, IdReusePolicy, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { FieldworkFlow, fieldworkReads, startFieldwork, type FieldworkOutcome } from "./fieldwork-flow.js";
import { createFieldworkGateway, createStudyNotifier, findFieldworkOutcome, stopFieldwork } from "./gateway.js";
import { fixedPanelService, type PanelService } from "./services.js";
import { StudyFlow, studyFlowId, studyReads, type FieldworkGateway, type StudyInput, type StudyReport, type StudyStatus } from "./study-flow.js";

export interface StudyView {
  readonly status: StudyStatus | "unknown";
  readonly rejection?: string;
  /** Fieldworks that have reported so far, by fieldwork number. */
  readonly endedFieldworks: readonly FieldworkOutcome[];
  readonly report?: StudyReport;
}

export interface FieldworkView {
  readonly fieldworkNumber: string;
  readonly panelId?: string;
  readonly status?: string;
  readonly responseCount?: number;
  readonly failure?: string;
}

/** The minimal controller: starts the process, triggers every user action, and reads state. */
export class StudyController {
  public constructor(
    private readonly client: Client,
    private readonly studyFlow: StudyFlow,
    private readonly fieldworkFlow: FieldworkFlow,
  ) {}

  // ---- studies ----

  /** Starts a study. Starting the same study number again attaches to the existing run. */
  public async startStudy(input: StudyInput): Promise<string> {
    const flowId = studyFlowId(input.studyNumber);
    await this.client.startFlow(this.studyFlow, flowId, input, {
      requestId: `start-${flowId}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
    return flowId;
  }

  /** Reads the study state, including its report once closed. Works on a closed study. */
  public async getStudy(studyNumber: string): Promise<StudyView> {
    try {
      const [status, rejection, outcomes, report] = await this.client.getAttributes(
        studyFlowId(studyNumber),
        studyReads.studyStatus,
        studyReads.studyRejection,
        studyReads.studyOutcomes,
        studyReads.studyReport,
      );
      return {
        status: (status as StudyStatus | undefined) ?? "starting",
        rejection,
        endedFieldworks: Object.values(outcomes ?? {}),
        report,
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return { status: "unknown", endedFieldworks: [] };
      throw error;
    }
  }

  /** What researchers read: the report of a closed study, or undefined while it is still open. */
  public async getStudyReport(studyNumber: string): Promise<StudyReport | undefined> {
    return (await this.getStudy(studyNumber)).report;
  }

  // ---- fieldwork, by its own number (the fieldwork team and other teams) ----

  /** Starts fieldwork directly, outside any study. Always carries the 30-day limit. */
  public async startFieldworkDirectly(fieldworkNumber: string, panelId: string): Promise<void> {
    await startFieldwork(this.client, this.fieldworkFlow, fieldworkNumber, { panelId });
  }

  public async getFieldwork(fieldworkNumber: string): Promise<FieldworkView> {
    try {
      const [panelId, status, responseCount, failure] = await this.client.getAttributes(
        fieldworkNumber,
        fieldworkReads.fieldworkPanel,
        fieldworkReads.fieldworkStatus,
        fieldworkReads.fieldworkResponseCount,
        fieldworkReads.fieldworkFailure,
      );
      return {
        fieldworkNumber,
        panelId,
        status,
        responseCount: responseCount === undefined ? undefined : Number(responseCount),
        failure,
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return { fieldworkNumber };
      throw error;
    }
  }

  /** Retries a fieldwork that is no longer running, under the same number. It is not linked to a study. */
  public async retryFieldwork(fieldworkNumber: string, panelId: string, retryId: string): Promise<void> {
    await startFieldwork(
      this.client,
      this.fieldworkFlow,
      fieldworkNumber,
      { panelId },
      IdReusePolicy.ALLOW_IF_NOT_RUNNING,
      `retry-${fieldworkNumber}-${retryId}`,
    );
  }

  /** Stops a running fieldwork. A linked study is told, so it can count the fieldwork as ended. */
  public async stopFieldwork(fieldworkNumber: string, reason: string): Promise<"stopped" | FieldworkOutcome> {
    const view = await this.getFieldwork(fieldworkNumber);
    const result = await stopFieldwork(this.client, fieldworkNumber, view.panelId ?? "", reason);
    if (result === "stopped") {
      const [studyId] = await this.client.getAttributes(fieldworkNumber, fieldworkReads.fieldworkStudy);
      if (studyId !== undefined) {
        // Tell the owning study now; its 31-day reconcile is only the backstop.
        await createStudyNotifier(this.client, this.studyFlow)(studyId, {
          fieldworkNumber, panelId: view.panelId ?? "", status: "stopped", failure: reason,
        });
      }
    }
    return result;
  }

  public async findFieldworkOutcome(fieldworkNumber: string, panelId: string) {
    return findFieldworkOutcome(this.client, fieldworkNumber, panelId);
  }
}

/** Wires Registry, Worker, and Client, and returns the controller. */
export async function startApplication(
  serverAddress: string,
  blobCacheDirectory: string,
  panels: PanelService = fixedPanelService,
) {
  let clientHolder: Client | undefined;
  const requireClient = (): Client => {
    if (clientHolder === undefined) throw new Error("Client is not ready");
    return clientHolder;
  };
  // Flows need each other's Client calls only through these late-bound holders.
  let studyFlowRef: StudyFlow | undefined;
  const gatewayHolder = { current: undefined as FieldworkGateway | undefined };
  const fieldworkFlow = new FieldworkFlow(panels, (studyId, outcome) =>
    createStudyNotifier(requireClient(), studyFlowRef!)(studyId, outcome),
  );
  const studyFlow = new StudyFlow(() => gatewayHolder.current!);
  studyFlowRef = studyFlow;

  const registry = new Registry([studyFlow, fieldworkFlow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  clientHolder = client;
  gatewayHolder.current = createFieldworkGateway(client, fieldworkFlow);

  return {
    controller: new StudyController(client, studyFlow, fieldworkFlow),
    client,
    async stop(): Promise<void> {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
