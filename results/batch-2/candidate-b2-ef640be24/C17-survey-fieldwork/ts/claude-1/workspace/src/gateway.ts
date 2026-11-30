import {
  Client,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  LongPollTimeoutError,
  StopType,
} from "@superdurable/dex";
import {
  fieldworkOutcomeCodec,
  startFieldwork,
  type FieldworkFlow,
  type FieldworkOutcome,
  type StudyNotifier,
} from "./fieldwork-flow.js";
import type { FieldworkGateway, StudyFlow } from "./study-flow.js";

/** Tells a study that a fieldwork ended. A closed study needs no notice. */
export function createStudyNotifier(client: Client, studyFlow: StudyFlow): StudyNotifier {
  return async (studyFlowId, outcome) => {
    try {
      await client.invokeRPC(studyFlow.recordFieldworkEnded, studyFlowId, outcome);
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return;
      throw error;
    }
  };
}

/** Final outcome of a fieldwork, or undefined while it still runs. */
export async function findFieldworkOutcome(
  client: Client,
  fieldworkNumber: string,
  panelId: string,
): Promise<FieldworkOutcome | undefined> {
  try {
    const result = await client.waitForFlow(fieldworkNumber, 5_000);
    if (result.status === "completed") {
      return result.singleOutput(fieldworkOutcomeCodec);
    }
    // Failed, canceled, or terminated without an outcome.
    const status = result.status === "failed" ? "failed" : "stopped";
    return { fieldworkNumber, panelId, status, failure: result.errorMessage ?? `fieldwork ${result.status}` };
  } catch (error: unknown) {
    if (error instanceof LongPollTimeoutError) return undefined;
    throw error;
  }
}

/**
 * Stops a fieldwork. FORCE_COMPLETE cancels its running Step, so it stops paying respondents,
 * and records a `stopped` outcome as its result.
 */
export async function stopFieldwork(
  client: Client,
  fieldworkNumber: string,
  panelId: string,
  reason: string,
): Promise<"stopped" | FieldworkOutcome> {
  const stoppedOutcome: FieldworkOutcome = { fieldworkNumber, panelId, status: "stopped", failure: reason };
  try {
    await client.stopFlow(fieldworkNumber, { type: StopType.FORCE_COMPLETE, output: stoppedOutcome, reason });
    return "stopped";
  } catch (error: unknown) {
    if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) throw error;
    const existing = await findFieldworkOutcome(client, fieldworkNumber, panelId);
    if (existing === undefined) throw error;
    return existing;
  }
}

export function createFieldworkGateway(client: Client, fieldworkFlow: FieldworkFlow): FieldworkGateway {
  return {
    start: (studyFlowId, fieldworkNumber, panelId) =>
      startFieldwork(client, fieldworkFlow, fieldworkNumber, { panelId, studyFlowId }),
    stop: (fieldworkNumber, panelId) =>
      stopFieldwork(client, fieldworkNumber, panelId, "study closed; fieldwork stopped"),
    findOutcome: (fieldworkNumber, panelId) => findFieldworkOutcome(client, fieldworkNumber, panelId),
  };
}

export { FlowNotFoundError };
