import {
  FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy,
  type Client,
} from "@superdurable/dex";
import { fieldworkId, fingerprint, type FieldworkOutcome, type FieldworkRequest } from "./domain.js";
import { fieldworkOutcome, fieldworkRequest, fieldworkStart, type FieldworkFlow } from "./fieldwork.js";

export async function startFieldwork(
  client: Client,
  flow: FieldworkFlow,
  request: FieldworkRequest,
  operation: string,
  joinExisting: boolean,
  allowRestart = true,
): Promise<string | undefined> {
  const id = fieldworkId(request.fieldworkNumber);
  const { input, options } = fieldworkStart(request, operation);
  try {
    return await client.startFlow(flow, id, input, allowRestart
      ? options
      : { ...options, idReusePolicy: IdReusePolicy.DISALLOW });
  } catch (error) {
    if (!(error instanceof FlowAlreadyStartedError)) throw error;
    if (!joinExisting) return undefined;
    const existing = await client.describeFlow(id);
    const [saved] = await client.getFlowRunAttributes(id, existing.runId, fieldworkRequest);
    if (saved?.panelId === request.panelId &&
        saved.fieldworkNumber === request.fieldworkNumber &&
        saved.questionnaire === request.questionnaire) {
      return existing.runId;
    }
    return undefined;
  }
}

export async function readFieldworkOutcome(
  client: Client, number: string, runId: string,
): Promise<FieldworkOutcome | undefined> {
  const id = fieldworkId(number);
  const unavailable = { status: "failed", reason: "run-unavailable" } as const;
  try {
    const info = await client.describeFlow(id, runId);
    if (info.status === "running") return undefined;
    const [outcome] = await client.getFlowRunAttributes(id, runId, fieldworkOutcome);
    return outcome ?? unavailable;
  } catch (error) {
    if (error instanceof FlowNotFoundError) return unavailable;
    throw error;
  }
}

export async function requestFieldworkStop(
  client: Client, flow: FieldworkFlow, number: string, runId: string, reason: "manual" | "quick-study",
): Promise<void> {
  try {
    await client.invokeRPCWithOptions(flow.requestStop, fieldworkId(number), { reason }, {
      requestId: fingerprint("stop-fieldwork", runId, reason),
    }, runId);
  } catch (error) {
    if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError ||
        error instanceof FlowNotFoundError) return;
    throw error;
  }
}
