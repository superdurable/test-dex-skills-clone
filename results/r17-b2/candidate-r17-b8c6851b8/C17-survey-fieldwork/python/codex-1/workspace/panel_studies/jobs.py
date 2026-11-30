import asyncio
import hashlib
import json
import re
from base64 import urlsafe_b64encode
from dataclasses import asdict

from dex import (
    AsyncClient, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus, FlowTimeoutPolicy, IdReusePolicy, RPCInvokeOptions,
    StartFlowOptions,
)

from .fieldwork import FIELDWORK_DEADLINE, FIELDWORK_OUTCOME, FIELDWORK_REQUEST, FieldworkFlow
from .models import FieldworkRequest, Outcome


def fieldwork_id(number: str) -> str:
    return flow_key("fieldwork", number)


def study_id(number: str) -> str:
    return flow_key("study", number)


def flow_key(domain: str, number: str) -> str:
    if re.fullmatch(r"[A-Za-z0-9_-]+", number):
        return f"{domain}-{number}"
    encoded = urlsafe_b64encode(number.encode()).decode().rstrip("=")
    return f"{domain}x-{encoded}"


class FieldworkConflict(Exception):
    pass


class FieldworkJobs:
    def __init__(self, flow: FieldworkFlow):
        self.flow = flow
        self.client: AsyncClient

    async def start(
        self, request: FieldworkRequest, request_id: str, *, join_running: bool = True,
    ) -> str:
        flow_id = fieldwork_id(request.fieldwork_number)
        # Dex deduplicates by request ID alone. Include the immutable payload.
        payload = json.dumps([request_id, asdict(request)], sort_keys=True)
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
            ignore_already_started=True,
            request_id=hashlib.sha256(payload.encode()).hexdigest(),
            timeout=FIELDWORK_DEADLINE,
            timeout_policy=FlowTimeoutPolicy.HANDLER,
        ).with_attribute(FIELDWORK_REQUEST, request)
        async with asyncio.timeout(20):
            try:
                return await self.client.start_flow(self.flow, flow_id, request, options)
            except FlowAlreadyStartedError as conflict:
                active = await self.client.describe_flow(flow_id)
                if join_running:
                    values = await self.client.get_attributes(
                        flow_id, FIELDWORK_REQUEST, run_id=active.run_id,
                    )
                    if values.get(FIELDWORK_REQUEST) == request:
                        return active.run_id
                raise FieldworkConflict(f"Fieldwork number {request.fieldwork_number} is in use") from conflict

    async def outcome(self, number: str, run_id: str) -> Outcome | None:
        flow_id = fieldwork_id(number)
        async with asyncio.timeout(20):
            try:
                info = await self.client.describe_flow(flow_id, run_id=run_id)
                if info.status is FlowStatus.RUNNING:
                    return None
                values = await self.client.get_attributes(
                    flow_id, FIELDWORK_OUTCOME, run_id=run_id,
                )
            except FlowNotFoundError:
                return Outcome("failed", reason="fieldwork_run_unavailable")
        return values.get(FIELDWORK_OUTCOME) or Outcome(
            "failed", reason=f"fieldwork_run_{info.status.value}_without_outcome",
        )

    async def stop(self, number: str, run_id: str, reason: str) -> str | None:
        async with asyncio.timeout(20):
            try:
                return await self.client.invoke_rpc(
                    self.flow.request_stop, fieldwork_id(number), reason,
                    run_id=run_id, options=RPCInvokeOptions(request_id=f"stop:{reason}"),
                )
            except (FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError):
                return None
