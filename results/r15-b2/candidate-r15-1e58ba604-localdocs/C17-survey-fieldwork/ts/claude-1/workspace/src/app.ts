import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import { FieldworkFlow, fieldworkInput, fieldworkOutcome, fieldworkStartOptions, fieldworkStatus } from "./fieldwork.js";
import { StudyFlow, studyReport, studyStatus, studyStopped, type FieldworkGateway } from "./study.js";
import { panel } from "./panel.js";
import { fieldworkNumberFor, studyFlowIdFor, type FieldworkInput, type FieldworkOutcome, type StudyInput } from "./types.js";

const isGone = (e: unknown) => e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowNotFoundError || e instanceof FlowClosingError;

export async function startApplication(serverAddress: string) {
  let client!: Client;

  async function startFieldwork(input: FieldworkInput, requestId: string): Promise<string> {
    try {
      return await client.startFlow(fieldworkFlow, input.fieldworkNumber, input, fieldworkStartOptions(requestId));
    } catch (e) {
      if (!(e instanceof FlowAlreadyStartedError)) throw e;
      // Someone else's fieldwork is running under this number: join it (the panel service joins too).
      return (await client.describeFlow(input.fieldworkNumber)).runId;
    }
  }

  const gateway: FieldworkGateway = {
    start: (studyFlowId, study, panelId) =>
      startFieldwork(
        { fieldworkNumber: fieldworkNumberFor(study.studyNumber, panelId), panelId, questionnaire: study.questionnaire, studyFlowId },
        `${studyFlowId}:start:${panelId}`,
      ),
    async stop(fieldworkNumber) {
      // Direct panel stop guarantees payments end even if the job lags; idempotent and safe before/after start.
      await panel.stop(fieldworkNumber);
      try { await client.invokeRPC(fieldworkFlow.requestStop, fieldworkNumber, "study closed"); } catch (e) { if (!isGone(e)) throw e; }
    },
    async outcome(fieldworkNumber, panelId, runId) {
      const info = await client.describeFlow(fieldworkNumber);
      if (info.status === "running") return undefined;
      const [recorded] = await client.getAttributes(fieldworkNumber, fieldworkOutcome);
      if (info.status === "completed" && recorded && (!runId || info.runId === runId)) return recorded;
      return { fieldworkNumber, panelId, status: "failed" } as FieldworkOutcome;
    },
  };

  const fieldworkFlow = new FieldworkFlow(async (studyFlowId, outcome) => {
    try { await client.invokeRPC(studyFlow.reportFieldwork, studyFlowId, outcome); } catch (e) { if (!isGone(e)) throw e; }
  });
  const studyFlow = new StudyFlow(gateway);
  const registry = new Registry([fieldworkFlow, studyFlow]);
  const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "fieldwork-blob-")), maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (e) {
    await worker.close(); blobCache.close(); throw e;
  }
  client = new Client(registry, blobCache, { serverAddress });

  return {
    async startStudy(input: StudyInput): Promise<{ flowId: string; runId: string }> {
      const flowId = studyFlowIdFor(input.studyNumber);
      const runId = await client.startFlow(studyFlow, flowId, input, { requestId: `start-${flowId}`, ignoreAlreadyStarted: true });
      return { flowId, runId };
    },
    async getStudy(studyNumber: string) {
      const flowId = studyFlowIdFor(studyNumber);
      const [status, report, stopped] = await client.getAttributes(flowId, studyStatus, studyReport, studyStopped);
      const info = await client.describeFlow(flowId);
      return { studyNumber, flowStatus: info.status, status: status ?? "starting", report, stoppedFieldwork: stopped };
    },
    async getReport(studyNumber: string) {
      const [report] = await client.getAttributes(studyFlowIdFor(studyNumber), studyReport);
      return report;
    },
    async startFieldwork(input: FieldworkInput, requestId?: string) {
      return startFieldwork(input, requestId ?? `direct-${randomUUID()}`);
    },
    /** Retry: start again with the stored input; only possible when the previous run has ended. */
    async retryFieldwork(fieldworkNumber: string) {
      const [stored] = await client.getAttributes(fieldworkNumber, fieldworkInput);
      if (!stored) throw new Error("unknown fieldwork");
      return startFieldwork(stored, `retry-${randomUUID()}`);
    },
    async stopFieldwork(fieldworkNumber: string): Promise<"stop-requested" | "already-ended"> {
      try {
        await client.invokeRPC(fieldworkFlow.requestStop, fieldworkNumber, "stop requested by fieldwork team");
        return "stop-requested";
      } catch (e) {
        if (isGone(e)) return "already-ended";
        throw e;
      }
    },
    async getFieldwork(fieldworkNumber: string) {
      const [status, outcome] = await client.getAttributes(fieldworkNumber, fieldworkStatus, fieldworkOutcome);
      const info = await client.describeFlow(fieldworkNumber);
      return { fieldworkNumber, flowStatus: info.status, runId: info.runId, status: status ?? "starting", outcome };
    },
    async stop() { await worker.close(); await client.close(); blobCache.close(); },
  };
}
