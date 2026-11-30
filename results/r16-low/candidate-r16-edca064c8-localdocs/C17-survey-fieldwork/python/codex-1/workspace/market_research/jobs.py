import asyncio
from dataclasses import asdict
from hashlib import sha256
import json
from uuid import uuid4

from dex import (
    AsyncClient, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus, RPCInvokeOptions, RpcLockConflictError,
)

from .fieldwork import (
    FIELDWORK_OUTCOME, FIELDWORK_REQUEST, STOP_REQUEST, Fieldwork, FieldworkInput,
    FieldworkOutcome, FieldworkView, StopRequest, fieldwork_id, fieldwork_start_options,
)


def request_key(operation: str, request: object, token: str) -> str:
    payload = json.dumps([operation, token, asdict(request)], sort_keys=True)
    return sha256(payload.encode()).hexdigest()


class FieldworkJobs:
    """The common admission and control path for studies and fieldwork operators."""

    def __init__(self, flow: Fieldwork) -> None:
        self.flow = flow
        self.client: AsyncClient

    async def admit(self, request: FieldworkInput, token: str) -> str | None:
        flow_id = fieldwork_id(request.fieldwork_number)
        request_id = request_key("start-fieldwork", request, token)
        try:
            return await self.client.start_flow(
                self.flow, flow_id, request, fieldwork_start_options(request, request_id)
            )
        except FlowAlreadyStartedError:
            current = await self.client.describe_flow(flow_id)
            view = await self.read_run(request.fieldwork_number, current.run_id)
            if view.request == request:
                return current.run_id
            return None

    async def read_run(self, number: str, run_id: str) -> FieldworkView:
        return await self.client.invoke_rpc(
            self.flow.read_fieldwork, fieldwork_id(number), run_id=run_id
        )

    async def read_latest(self, number: str) -> FieldworkView:
        values = await self.client.get_attributes(
            fieldwork_id(number), FIELDWORK_REQUEST, FIELDWORK_OUTCOME, STOP_REQUEST
        )
        return FieldworkView(
            values[FIELDWORK_REQUEST], values[FIELDWORK_OUTCOME], values.get(STOP_REQUEST)
        )

    async def terminal(self, number: str, run_id: str) -> FieldworkOutcome | None:
        try:
            latest = await self.client.describe_flow(fieldwork_id(number))
            if latest.run_id == run_id and latest.status == FlowStatus.RUNNING:
                return None
            # A newer run is possible only after the claimed run has closed.
            # This SDK supports exact-run RPCs even when DescribeFlow is latest-only.
            view = await self.read_run(number, run_id)
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
            return FieldworkOutcome("failed", reason="fieldwork_run_unavailable")

        if view.outcome.status in ("starting", "running"):
            return FieldworkOutcome("failed", reason="fieldwork_closed_without_result")
        return view.outcome

    async def stop(
        self, number: str, run_id: str, request: StopRequest, token: str | None = None
    ) -> str:
        options = RPCInvokeOptions(
            request_id=request_key("stop-fieldwork", request, token or uuid4().hex)
        )
        for attempt in range(5):
            try:
                await self.client.invoke_rpc(
                    self.flow.request_stop, fieldwork_id(number), request,
                    run_id=run_id, options=options,
                )
                return "stop_requested"
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
                return "already_ending_or_ended"
            except RpcLockConflictError:
                if attempt == 4:
                    raise
                await asyncio.sleep(0.05 * 2 ** attempt)
        raise AssertionError("unreachable")
