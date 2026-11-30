"""Client-side operations on fieldwork, shared by the study Flow and the controller."""
from __future__ import annotations

import hashlib
import uuid
from dataclasses import dataclass

from dex import (
    AsyncClient, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus, IdReusePolicy, StartFlowOptions,
)

from .fieldwork_flow import OUTCOME, REQUEST, FieldworkFlow
from .models import FIELDWORK_LIMIT, FieldworkOutcome, FieldworkRequest


class ClientHolder:
    """Flows are built before the Client (the Client needs the Registry); this closes the loop."""

    client: AsyncClient | None = None

    def get(self) -> AsyncClient:
        assert self.client is not None, "client not attached"
        return self.client


def request_id_for(req: FieldworkRequest) -> str:
    raw = f"{req.fieldwork_number}|{req.panel_id}|{req.questionnaire}"
    return "start:" + hashlib.sha256(raw.encode()).hexdigest()


async def start_fieldwork(
    client: AsyncClient, flow: FieldworkFlow, req: FieldworkRequest, request_id: str | None = None
) -> tuple[bool, str]:
    """Start fieldwork under its fieldwork number.

    Returns (admitted, run_id). Not admitted: the number is running for a request with
    different details. A running fieldwork with the same details is joined (admitted).
    A resend with the same request ID starts nothing again.
    """
    options = StartFlowOptions(
        timeout=FIELDWORK_LIMIT,  # every fieldwork ends by itself after 30 days
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        ignore_already_started=True,
        request_id=request_id or request_id_for(req),
    ).with_attribute(REQUEST, req)
    try:
        run_id = await client.start_flow(flow, req.fieldwork_number, req, options)
        return True, run_id
    except FlowAlreadyStartedError:
        pass
    info = await client.describe_flow(req.fieldwork_number)
    values = await client.get_attributes(req.fieldwork_number, REQUEST)
    if values.get(REQUEST) == req:
        return True, info.run_id
    return False, ""


async def retry_fieldwork(client: AsyncClient, flow: FieldworkFlow, fieldwork_number: str) -> tuple[bool, str]:
    """Start the fieldwork again with its earlier details (a new start request)."""
    values = await client.get_attributes(fieldwork_number, REQUEST)
    req = values.get(REQUEST)
    if req is None:
        raise LookupError(f"unknown fieldwork {fieldwork_number}")
    return await start_fieldwork(client, flow, req, request_id=f"retry:{uuid.uuid4().hex}")


async def request_stop(client: AsyncClient, flow: FieldworkFlow, fieldwork_number: str) -> bool:
    """True when the stop request was accepted; False when the fieldwork already ended."""
    try:
        await client.invoke_rpc(
            flow.request_stop, fieldwork_number,
            options=_rpc_options(f"stop:{fieldwork_number}"),
        )
        return True
    except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
        return False


def _rpc_options(request_id: str):
    from dex import RPCInvokeOptions

    return RPCInvokeOptions(request_id=request_id)


async def read_fieldwork(client: AsyncClient, fieldwork_number: str) -> tuple[str, FieldworkOutcome | None]:
    """(state, outcome): state is running, ended, or unknown. Reads the latest run."""
    try:
        info = await client.describe_flow(fieldwork_number)
    except FlowNotFoundError:
        return "unknown", None
    if info.status is FlowStatus.RUNNING:
        return "running", None
    values = await client.get_attributes(fieldwork_number, OUTCOME)
    outcome = values.get(OUTCOME)
    if outcome is None or outcome.status not in ("completed", "failed", "stopped"):
        outcome = FieldworkOutcome("failed")  # run closed without recording an outcome
    return "ended", outcome
