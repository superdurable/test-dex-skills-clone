import {
  Client, FlowAlreadyStartedError, IdReusePolicy, InitialAttribute, FlowTimeoutPolicy,
} from "@superdurable/dex";
import {
  FIELDWORK_LIMIT_MS, fieldworkDetails, fieldworkOutcome,
  type FieldworkFlow, type FieldworkOutcome, type FieldworkRequest,
} from "./fieldwork.js";

export type Admission =
  | { readonly admitted: true; readonly runId: string }
  | { readonly admitted: false; readonly reason: string };

/**
 * Starts the fieldwork Flow for a fieldwork number. A start with the same request ID repeats the same
 * start; a start while another run with the same details is running joins it; a start while a run with
 * different details is running is refused. After a run ended, a new request ID starts a new run.
 */
export async function admitFieldwork(
  client: Client, flow: FieldworkFlow, request: FieldworkRequest, requestId: string,
): Promise<Admission> {
  try {
    const runId = await client.startFlow(flow, request.fieldworkNumber, request, {
      requestId,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
      timeoutMs: FIELDWORK_LIMIT_MS,
      timeoutPolicy: FlowTimeoutPolicy.HANDLER,
      attributes: [InitialAttribute.of(fieldworkDetails, request)],
    });
    return { admitted: true, runId };
  } catch (error) {
    if (!(error instanceof FlowAlreadyStartedError)) throw error;
  }
  const info = await client.describeFlow(request.fieldworkNumber);
  if (info.status !== "running") throw new Error("fieldwork run changed during admission; retry");
  const [existing] = await client.getFlowRunAttributes(request.fieldworkNumber, info.runId, fieldworkDetails);
  if (existing && existing.panelId === request.panelId && existing.questionnaire === request.questionnaire) {
    return { admitted: true, runId: info.runId };
  }
  return { admitted: false, reason: "fieldwork number already running for a request with different details" };
}

export interface RunState {
  readonly status: "running" | "ended";
  readonly outcome?: FieldworkOutcome;
  readonly details?: FieldworkRequest;
  readonly runId: string;
}

/** Reads one run (the latest when runId is omitted): running, or ended with its recorded outcome. */
export async function readFieldwork(client: Client, fieldworkNumber: string, runId?: string): Promise<RunState> {
  const info = await client.describeFlow(fieldworkNumber, runId);
  const [details, outcome] = await client.getFlowRunAttributes(fieldworkNumber, info.runId, fieldworkDetails, fieldworkOutcome);
  if (outcome) return { status: "ended", outcome, details, runId: info.runId };
  if (info.status === "running") return { status: "running", details, runId: info.runId };
  // Closed without recording an outcome (for example stopped through Dex directly).
  return {
    status: "ended", details, runId: info.runId,
    outcome: { status: "failed", reason: `fieldwork flow closed as ${info.status} without an outcome` },
  };
}
