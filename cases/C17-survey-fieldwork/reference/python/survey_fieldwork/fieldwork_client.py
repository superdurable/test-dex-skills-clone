"""Starts, reads, and stops fieldwork through the Dex Client, by fieldwork number and run ID."""

from __future__ import annotations

from dataclasses import replace

from dex import (
    AsyncClient,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    RPCInvokeOptions,
    SearchFlowEntry,
    StartFlowOptions,
)

from survey_fieldwork.fieldwork_flow import (
    ASSIGNMENT_KEY_INDEX_KEY,
    RESPONSE_COUNT_INDEX_KEY,
    STOP_SOURCE_INDEX_KEY,
    FieldworkFlow,
)
from survey_fieldwork.survey_models import (
    FIELDWORK_FLOW_TYPE,
    FIELDWORK_STOPPED_AT_CLOSE,
    FIELDWORK_TIMEOUT,
    FieldworkRecord,
    FieldworkRequest,
    StopFieldworkRequest,
)
from survey_fieldwork.survey_models import fieldwork_assignment_key as assignment_key_of


class ClaimedRunNotVisibleError(Exception):
    """Search does not show the run yet; the Step retries."""


async def start_fieldwork_run(
    client: AsyncClient,
    fieldwork: FieldworkFlow,
    request: FieldworkRequest,
    request_id: str,
    reuse: IdReusePolicy,
) -> str:
    """Starts one fieldwork run with the 30-day timeout; its first Step writes the assignment key.

    Returns the run ID, or the existing run when the Request ID matches its start.
    """
    options = StartFlowOptions(
        timeout=FIELDWORK_TIMEOUT,
        id_reuse_policy=reuse,
        request_id=request_id,
        ignore_already_started=True,
    )
    return await client.start_flow(fieldwork, request.fieldwork_number, request, options)


async def find_fieldwork_run(
    client: AsyncClient, fieldwork_number: str, run_id: str
) -> SearchFlowEntry | None:
    """Reads one specific run through search, which addresses a run by its run ID.

    describe_flow and get_attributes read only the latest run of a Flow ID, so a later run of
    the same fieldwork number would hide the claimed one. Returns None while search does not
    show the run; any other failure raises.
    """
    page = await client.search_flows(f"RunId = '{run_id}'", 10)
    for entry in page.flows:
        if entry.run_id == run_id and entry.flow_id == fieldwork_number:
            return entry
    return None


async def reconcile_fieldwork(
    client: AsyncClient, fieldwork_number: str, record: FieldworkRecord
) -> FieldworkRecord:
    """Reads the claimed run of a fieldwork through search: its status and indexed count.

    Returns the record unchanged while that run runs or is not visible yet. A replacement run
    under the same number never changes the outcome. Any other failure raises, so the Step retries.
    """
    entry = await find_fieldwork_run(client, fieldwork_number, record.run_id)
    if entry is None or entry.status is FlowStatus.RUNNING:
        return record
    return terminal_record_from_entry(entry, record)


def terminal_record_from_entry(entry: SearchFlowEntry, record: FieldworkRecord) -> FieldworkRecord:
    """Returns the record with the terminal state of a run that search shows as ended.

    A completed run also gets its indexed response count.
    """
    if entry.status is not FlowStatus.COMPLETED:
        # A report cached from a run that then failed or was stopped is not a result.
        return replace(record, status=entry.status.value, response_count=None)
    ended = replace(record, status=entry.status.value)
    if ended.response_count is not None:
        return ended
    indexed = entry.indexed_attributes.get(RESPONSE_COUNT_INDEX_KEY)
    if indexed is None:
        return ended
    return replace(ended, response_count=int(indexed.data))


async def claim_existing_run(client: AsyncClient, request: FieldworkRequest) -> str:
    """Decides whether a study may track the latest run that another start created.

    Returns that run's ID only when its indexed assignment key equals the request's, and an
    empty string otherwise. Raises for any other failure, including a run search does not show
    yet, so the Step retries.
    """
    try:
        info = await client.describe_flow(request.fieldwork_number)
    except FlowNotFoundError:
        return ""
    if info.flow_type != FIELDWORK_FLOW_TYPE:
        return ""
    entry = await find_fieldwork_run(client, request.fieldwork_number, info.run_id)
    if entry is None:
        raise ClaimedRunNotVisibleError(request.fieldwork_number)
    indexed = entry.indexed_attributes.get(ASSIGNMENT_KEY_INDEX_KEY)
    if indexed is None and entry.status is FlowStatus.RUNNING:
        # The run's first Step has not written its key yet.
        raise ClaimedRunNotVisibleError(request.fieldwork_number)
    if indexed is None or indexed.data != assignment_key_of(request):
        return ""
    return info.run_id


async def classify_stop_list_run(
    client: AsyncClient, fieldwork_number: str, record: FieldworkRecord, stop_source: str
) -> FieldworkRecord | None:
    """Reads the claimed run once by run ID and classifies it for the close from that record.

    Returns None while the run runs or search does not show it. For an ended run, returns a
    stopped-at-close record when its indexed stop source equals ``stop_source`` (this study
    stopped it), and otherwise the run's own terminal state. Any other failure raises.
    """
    entry = await find_fieldwork_run(client, fieldwork_number, record.run_id)
    if entry is None or entry.status is FlowStatus.RUNNING:
        return None
    indexed = entry.indexed_attributes.get(STOP_SOURCE_INDEX_KEY)
    if indexed is not None and indexed.data == stop_source:
        return stopped_at_close_record(record)
    return terminal_record_from_entry(entry, record)


def stopped_at_close_record(record: FieldworkRecord) -> FieldworkRecord:
    """Returns the outcome of a claimed run that this study stopped at its close."""
    return FieldworkRecord(record.panel_id, FIELDWORK_STOPPED_AT_CLOSE, record.run_id)


async def stop_fieldwork_run(
    client: AsyncClient,
    fieldwork: FieldworkFlow,
    fieldwork_number: str,
    run_id: str,
    stop_source: str,
    reason: str,
) -> bool:
    """Asks the claimed run to end through its own Steps.

    stop_flow addresses only the latest run of a Flow ID, so the fieldwork's own RPC checks the
    run ID instead. Returns True when that run stopped, and False when it had already ended.
    """
    try:
        stopped = await client.invoke_rpc(
            fieldwork.stop_fieldwork_run,
            fieldwork_number,
            StopFieldworkRequest(run_id, reason, stop_source),
            options=RPCInvokeOptions(request_id=stop_source),
        )
    except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
        return False
    return bool(stopped)
