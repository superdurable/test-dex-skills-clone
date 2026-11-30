/** Starts, reads, and stops fieldwork through the Dex Client, by fieldwork number and run ID. */

import {
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  InitialAttribute,
  type Client,
  type FlowInfo,
  type FlowStatus,
  type IdReusePolicy,
  type SearchFlowEntry,
} from "@superdurable/dex";

import {
  ASSIGNMENT_KEY_INDEX_KEY,
  RESPONSE_COUNT_INDEX_KEY,
  STOP_SOURCE_INDEX_KEY,
  fieldworkAssignmentKey,
  type FieldworkFlow,
} from "./fieldwork-flow.js";
import {
  FIELDWORK_FLOW_TYPE,
  FIELDWORK_STOPPED_AT_CLOSE,
  FIELDWORK_TIMEOUT_MS,
  fieldworkAssignmentKey as assignmentKeyOf,
  type FieldworkRecord,
  type FieldworkRequest,
} from "./survey-models.js";

/** Search does not show the run yet; the Step retries. */
export class ClaimedRunNotVisibleError extends Error {}

/** The record status of a terminal Flow status. */
export function fieldworkStatusOf(status: FlowStatus): string {
  return status === "cancelled" ? "canceled" : status;
}

/**
 * Starts one fieldwork run with its assignment key written at the start and the 30-day timeout.
 * Returns the run ID, or the existing run when the Request ID matches its start.
 */
export async function startFieldworkRun(
  client: Client,
  fieldwork: FieldworkFlow,
  request: FieldworkRequest,
  requestId: string,
  reuse: (typeof IdReusePolicy)[keyof typeof IdReusePolicy],
): Promise<string> {
  return client.startFlow(fieldwork, request.fieldworkNumber, request, {
    timeoutMs: FIELDWORK_TIMEOUT_MS,
    idReusePolicy: reuse,
    requestId,
    ignoreAlreadyStarted: true,
    attributes: [InitialAttribute.of(fieldworkAssignmentKey, assignmentKeyOf(request))],
  });
}

/**
 * Reads one specific run through search, which addresses a run by its run ID. describeFlow and
 * getAttributes read only the latest run of a Flow ID, so a later run of the same fieldwork
 * number would hide the claimed one. Returns undefined while search does not show the run.
 */
async function findFieldworkRun(
  client: Client,
  fieldworkNumber: string,
  runId: string | undefined,
): Promise<SearchFlowEntry | undefined> {
  if (runId === undefined) {
    return undefined;
  }
  const page = await client.searchFlows(`RunId = '${runId}'`, 10);
  return page.flows.find((entry) => entry.runId === runId && entry.flowId === fieldworkNumber);
}

/**
 * Reads the claimed run of a fieldwork through search: its status and indexed count. Returns the
 * record unchanged while that run runs or is not visible yet. A replacement run under the same
 * number never changes the outcome. Any other failure throws, so the Step retries.
 */
export async function reconcileFieldwork(
  client: Client,
  fieldworkNumber: string,
  record: FieldworkRecord,
): Promise<FieldworkRecord> {
  const entry = await findFieldworkRun(client, fieldworkNumber, record.runId);
  if (entry === undefined || entry.status === "running") {
    return record;
  }
  return terminalRecordFromEntry(entry, record);
}

/** Returns the record with the terminal state of a run that search shows as ended, and its indexed count when it completed. */
function terminalRecordFromEntry(entry: SearchFlowEntry, record: FieldworkRecord): FieldworkRecord {
  if (entry.status !== "completed") {
    // A report cached from a run that then failed or was stopped is not a result.
    return { panelId: record.panelId, status: fieldworkStatusOf(entry.status), runId: record.runId };
  }
  const ended: FieldworkRecord = { ...record, status: "completed" };
  if (ended.responseCount !== undefined) {
    return ended;
  }
  const indexed = entry.indexedAttributes.get(RESPONSE_COUNT_INDEX_KEY);
  return indexed === undefined ? ended : { ...ended, responseCount: Number(indexed) };
}

/**
 * Decides whether a study may track the latest run that another start created. Returns that
 * run's ID only when its indexed assignment key equals the request's, and undefined otherwise.
 * Throws for any other failure, including a run search does not show yet, so the Step retries.
 */
export async function claimExistingRun(client: Client, request: FieldworkRequest): Promise<string | undefined> {
  let info: FlowInfo;
  try {
    info = await client.describeFlow(request.fieldworkNumber);
  } catch (error) {
    if (error instanceof FlowNotFoundError) {
      return undefined;
    }
    throw error;
  }
  if (info.flowType !== FIELDWORK_FLOW_TYPE) {
    return undefined;
  }
  const entry = await findFieldworkRun(client, request.fieldworkNumber, info.runId);
  if (entry === undefined) {
    throw new ClaimedRunNotVisibleError(request.fieldworkNumber);
  }
  return entry.indexedAttributes.get(ASSIGNMENT_KEY_INDEX_KEY) === assignmentKeyOf(request) ? info.runId : undefined;
}

/**
 * Reads the claimed run once through search by run ID and classifies it for the close from that
 * one record. Returns undefined while the run runs or search does not show it. For an ended run,
 * returns a stopped-at-close record when its indexed stop source equals stopSource (this study
 * stopped it), and otherwise the run's own terminal state. Any other failure throws.
 */
export async function classifyStopListRun(
  client: Client,
  fieldworkNumber: string,
  record: FieldworkRecord,
  stopSource: string,
): Promise<FieldworkRecord | undefined> {
  const entry = await findFieldworkRun(client, fieldworkNumber, record.runId);
  if (entry === undefined || entry.status === "running") {
    return undefined;
  }
  if (entry.indexedAttributes.get(STOP_SOURCE_INDEX_KEY) === stopSource) {
    return stoppedAtCloseRecord(record);
  }
  return terminalRecordFromEntry(entry, record);
}

/** Returns the outcome of a claimed run that this study stopped at its close. */
export function stoppedAtCloseRecord(record: FieldworkRecord): FieldworkRecord {
  return { panelId: record.panelId, status: FIELDWORK_STOPPED_AT_CLOSE, runId: record.runId };
}

/**
 * Asks the claimed run to end through its own Steps. stopFlow addresses only the latest run of a
 * Flow ID, so the fieldwork's own RPC checks the run ID instead. Returns true when that run
 * stopped, and false when it had already ended.
 */
export async function stopFieldworkRun(
  client: Client,
  fieldwork: FieldworkFlow,
  fieldworkNumber: string,
  runId: string,
  stopSource: string,
  reason: string,
): Promise<boolean> {
  try {
    const stopped: boolean = await client.invokeRPCWithOptions(
      fieldwork.stopFieldworkRun,
      fieldworkNumber,
      { runId, reason, stopSource },
      { requestId: stopSource },
    );
    return stopped;
  } catch (error) {
    if (
      error instanceof FlowNotActiveOrNotFoundError ||
      error instanceof FlowNotFoundError ||
      error instanceof FlowClosingError
    ) {
      return false;
    }
    throw error;
  }
}
