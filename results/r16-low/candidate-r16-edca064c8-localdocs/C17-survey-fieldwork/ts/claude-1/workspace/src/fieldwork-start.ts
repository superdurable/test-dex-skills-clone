import {
  Client,
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  InitialAttribute,
  FlowTimeoutPolicy,
} from "@superdurable/dex";
import {
  FIELDWORK_LIFETIME_MS,
  FieldworkFlow,
  fieldworkDetails,
  fieldworkOutcome,
  fieldworkPhase,
  type FieldworkOutcome,
} from "./fieldwork-flow.js";

export interface FieldworkRequest {
  readonly fieldworkNumber: string;
  readonly panelId: string;
  readonly questionnaire: string;
}

export type StartResult =
  | { readonly admitted: true; readonly runId: string; readonly joined: boolean }
  | { readonly admitted: false; readonly reason: string };

/**
 * Starts fieldwork as its own top-level Flow whose Flow ID is the fieldwork number.
 * `requestId` makes a repeat of the same logical start safe. A run that is already going for the same
 * details is joined; one going for different details is refused.
 */
export async function startOrJoinFieldwork(
  client: Client,
  flow: FieldworkFlow,
  request: FieldworkRequest,
  requestId: string,
): Promise<StartResult> {
  const details = { panelId: request.panelId, questionnaire: request.questionnaire };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const runId = await client.startFlow(
        flow,
        request.fieldworkNumber,
        { ...request, polls: 0 },
        {
          requestId,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
          timeoutMs: FIELDWORK_LIFETIME_MS,
          timeoutPolicy: FlowTimeoutPolicy.HANDLER,
          attributes: [InitialAttribute.of(fieldworkDetails, details), InitialAttribute.of(fieldworkPhase, "starting")],
        },
      );
      return { admitted: true, runId, joined: false };
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
    // Another request owns the latest run. Join it only when it is running for the same details.
    let info;
    try {
      info = await client.describeFlow(request.fieldworkNumber);
    } catch (error) {
      if (error instanceof FlowNotFoundError) continue;
      throw error;
    }
    if (info.status !== "running") continue; // closed in between: start again
    const [existing] = await client.getAttributes(request.fieldworkNumber, fieldworkDetails);
    const again = await client.describeFlow(request.fieldworkNumber);
    if (again.runId !== info.runId) continue; // the latest run changed while reading
    if (existing && existing.panelId === details.panelId && existing.questionnaire === details.questionnaire) {
      return { admitted: true, runId: info.runId, joined: true };
    }
    return {
      admitted: false,
      reason: `fieldwork ${request.fieldworkNumber} is already running for different details`,
    };
  }
  throw new Error(`could not settle the start of fieldwork ${request.fieldworkNumber}`);
}

export type FieldworkView =
  | { readonly state: "running" | "closed-without-result"; readonly runId: string }
  | { readonly state: "ended"; readonly runId: string; readonly outcome: FieldworkOutcome };

/** Reads the latest run of a fieldwork number: still running, or ended with its outcome. */
export async function readFieldwork(client: Client, fieldworkNumber: string): Promise<FieldworkView | undefined> {
  let info;
  try {
    info = await client.describeFlow(fieldworkNumber);
  } catch (error) {
    if (error instanceof FlowNotFoundError) return undefined;
    throw error;
  }
  if (info.status === "running") return { state: "running", runId: info.runId };
  try {
    const [outcome] = await client.getAttributes(fieldworkNumber, fieldworkOutcome);
    if (outcome) return { state: "ended", runId: info.runId, outcome };
  } catch (error) {
    if (!(error instanceof FlowNotFoundError)) throw error;
  }
  return { state: "closed-without-result", runId: info.runId };
}

/** Asks fieldwork to stop. Returns false when it had already ended (nothing to stop). */
export async function requestStop(client: Client, flow: FieldworkFlow, fieldworkNumber: string, reason: string): Promise<boolean> {
  try {
    await client.invokeRPC(flow.stopFieldwork, fieldworkNumber, reason);
    return true;
  } catch (error) {
    if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) return false;
    throw error;
  }
}
