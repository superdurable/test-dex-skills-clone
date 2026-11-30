from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

import httpx
from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, Flow,
    FlowAlreadyStartedError, FlowInfo, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    FlowStatus, FlowTimeoutPolicy,
    IdReusePolicy, PersistenceSchema, RetryPolicy, RPCResult, StartFlowOptions,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, dead_end, go_to,
    graceful_complete, rpc,
)


FIELDWORK_LIMIT = timedelta(days=30)
FIELDWORK_QUEUE = "survey-fieldwork"
PANEL_RETRIES = RetryPolicy(
    maximum_interval=timedelta(seconds=5), total_duration=timedelta(minutes=2)
)


@dataclass(frozen=True)
class Fieldwork:
    fieldwork_number: str
    panel_id: str
    questionnaire: str


@dataclass(frozen=True)
class StopRequest:
    reason: str
    study_run_id: str = ""


@dataclass(frozen=True)
class FieldworkResult:
    status: str
    response_count: int | None = None
    reason: str = ""
    stopped_by_study: str = ""


JOB = Attribute("fieldwork", Fieldwork)
RESULT = Attribute("fieldwork-result", FieldworkResult)
PHASE = Attribute("fieldwork-phase", str)
STOP_REQUESTS = Channel("stop-requests", StopRequest)
STOP_INTENT = Attribute("stop-intent", StopRequest)


class FieldworkConflict(ValueError):
    pass


class PanelService:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    async def request(
        self, method: str, path: str, body: dict[str, str] | None = None
    ) -> FieldworkResult:
        response = await self.http.request(method, path, json=body)
        response.raise_for_status()
        data = response.json()
        status = data["status"]
        if status == "completed":
            count = data["response_count"]
            if type(count) is not int or count < 0:
                raise ValueError("Panel service returned an invalid response count")
            return FieldworkResult(status, count)
        if status in ("running", "failed", "stopped"):
            return FieldworkResult(status)
        raise ValueError(f"Unexpected panel service status {status!r}")

    async def start(self, job: Fieldwork, reference: str) -> FieldworkResult:
        return await self.request("POST", "/panel/fieldwork", {
            "reference": reference,
            "fieldwork_number": job.fieldwork_number,
            "panel_id": job.panel_id,
            "questionnaire": job.questionnaire,
        })

    async def status(self, number: str) -> FieldworkResult:
        return await self.request("GET", self.path(number))

    async def stop(self, number: str) -> FieldworkResult:
        return await self.request("POST", self.path(number) + "/stop")

    @staticmethod
    def path(number: str) -> str:
        return "/panel/fieldwork/" + quote(number, safe="")


def save_result(context: Context, result: FieldworkResult) -> None:
    RESULT.set(context, result)
    PHASE.set(context, result.status)


# dex:group group-id:panel group-label:"Panel fieldwork"
# dex:explanation text:"Start or join fieldwork using a stable panel service reference."
class StartOnPanel(Step[Fieldwork]):
    def __init__(self, panel: PanelService) -> None:
        self.panel = panel

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=PANEL_RETRIES).on_execute_failure_proceed_to(
            RecoverPanel
        )

    async def execute(self, context: AsyncContext, input: Fieldwork) -> StepDecision:
        if datetime.now(timezone.utc) >= context.flow_started_at + FIELDWORK_LIMIT:
            return go_to(StopOnPanel, StopRequest("deadline"))
        await self.panel.start(input, f"fieldwork:{context.run_id}")
        PHASE.set(context, "running")
        # A replayed start returns its original response. Read fresh status next.
        return go_to(CheckPanel, True)


# dex:group group-id:panel group-label:"Panel fieldwork"
# dex:explanation text:"Check panel status or act on a queued request to stop."
class CheckPanel(Step[bool]):
    def __init__(self, panel: PanelService, poll_interval: timedelta) -> None:
        self.panel = panel
        self.poll_interval = poll_interval

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=PANEL_RETRIES).on_execute_failure_proceed_to(
            RecoverPoll
        )

    def wait_for(self, context: Context, input: bool) -> Wait:
        return Wait.any_of(
            STOP_REQUESTS.for_one(),
            Timer.by_duration(timedelta(0) if input else self.poll_interval),
        )

    async def execute(self, context: AsyncContext, input: bool) -> StepDecision:
        requests = STOP_REQUESTS.results(context)
        intent = STOP_INTENT.get(context)
        if intent or requests:
            PHASE.set(context, "stopping")
            return go_to(StopOnPanel, intent or requests[0])
        if datetime.now(timezone.utc) >= context.flow_started_at + FIELDWORK_LIMIT:
            return go_to(StopOnPanel, StopRequest("deadline"))
        result = await self.panel.status(JOB.get(context).fieldwork_number)
        if result.status == "running":
            return go_to(CheckPanel, False)
        save_result(context, result)
        return graceful_complete(result)


# dex:group group-id:panel group-label:"Panel fieldwork"
# dex:explanation text:"Reconcile payment after repeated errors starting panel fieldwork."
class RecoverPanel(Step[Fieldwork]):
    def execute(self, context: Context, input: Fieldwork) -> StepDecision:
        return go_to(StopOnPanel, StopRequest("start_error"))


# dex:group group-id:panel group-label:"Panel fieldwork"
# dex:explanation text:"Reconcile payment after repeated errors checking panel status."
class RecoverPoll(Step[bool]):
    def execute(self, context: Context, input: bool) -> StepDecision:
        return go_to(StopOnPanel, StopRequest("status_error"))


# dex:group group-id:stop group-label:"Stop payment"
# dex:explanation text:"Stop panel payments and record the status confirmed by the panel service."
class StopOnPanel(Step[StopRequest]):
    def __init__(self, panel: PanelService) -> None:
        self.panel = panel

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=PANEL_RETRIES).on_execute_failure_proceed_to(
            RetryStop
        )

    async def execute(self, context: AsyncContext, input: StopRequest) -> StepDecision:
        result = await self.panel.stop(JOB.get(context).fieldwork_number)
        if result.status == "running":
            raise RuntimeError("Panel service has not confirmed that payments ended")
        if result.status == "stopped":
            result = FieldworkResult("stopped", reason=input.reason,
                                     stopped_by_study=input.study_run_id)
        save_result(context, result)
        return graceful_complete(result)


# dex:group group-id:stop group-label:"Stop payment"
# dex:explanation text:"Keep the stop pending when the panel service cannot confirm it."
class RetryStop(Step[StopRequest]):
    def wait_for(self, context: Context, input: StopRequest) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: StopRequest) -> StepDecision:
        return go_to(StopOnPanel, input)


class FieldworkFlow(Flow[Fieldwork]):
    def __init__(self, panel: PanelService, poll_interval: timedelta) -> None:
        self.start = StartOnPanel(panel)
        self.check = CheckPanel(panel, poll_interval)
        self.stop = StopOnPanel(panel)
        self.recover_start = RecoverPanel()
        self.recover_poll = RecoverPoll()
        self.retry_stop = RetryStop()

    def get_steps(self) -> StepList[Fieldwork]:
        return StepList.start_step(self.start).other_steps(
            self.check, self.stop, self.recover_start, self.recover_poll, self.retry_stop
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB, RESULT, PHASE, STOP_REQUESTS, STOP_INTENT)

    def handle_timeout(self, context: Context) -> StepDecision:
        STOP_REQUESTS.publish(context, StopRequest("deadline"))
        return dead_end()

    @rpc(lock_attributes=(STOP_INTENT.lock(),))
    def request_stop(self, context: Context, input: StopRequest) -> RPCResult[bool]:
        if STOP_INTENT.get(context) is None:
            STOP_INTENT.set(context, input)
            STOP_REQUESTS.publish(context, input)
        return RPCResult(True)

    @rpc
    def read_attempt(self, context: Context) -> RPCResult[FieldworkAttempt]:
        return RPCResult(FieldworkAttempt(
            JOB.get(context), PHASE.get(context), RESULT.get(context)
        ))


@dataclass(frozen=True)
class FieldworkAttempt:
    job: Fieldwork
    phase: str
    result: FieldworkResult | None


def fieldwork_id(number: str) -> str:
    return "fieldwork-" + quote(number, safe="")


async def start_fieldwork(
    client: AsyncClient, flow: FieldworkFlow, job: Fieldwork, request_id: str,
    *, retry: bool = False, start_if_ended: bool = False,
) -> str:
    flow_id = fieldwork_id(job.fieldwork_number)
    options = StartFlowOptions(
        request_id=request_id,
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING if retry else IdReusePolicy.DISALLOW,
        timeout=FIELDWORK_LIMIT,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
        task_queue=FIELDWORK_QUEUE,
    ).with_attribute(JOB, job).with_attribute(PHASE, "starting")

    # Dex adjudicates concurrent initial starts. On conflict, claim only the
    # run whose immutable job matches, using a run-scoped read.
    try:
        return await client.start_flow(flow, flow_id, job, options)
    except FlowAlreadyStartedError:
        if retry:
            raise FieldworkConflict("Another fieldwork attempt is active") from None

    existing = await claim_fieldwork(client, flow, job)
    if start_if_ended and existing.status is not FlowStatus.RUNNING:
        restart = replace(options, id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING)
        try:
            return await client.start_flow(flow, flow_id, job, restart)
        except FlowAlreadyStartedError:
            # A concurrent starter won after the earlier attempt closed.
            existing = await claim_fieldwork(client, flow, job)
    return existing.run_id


async def claim_fieldwork(client: AsyncClient, flow: FieldworkFlow, job: Fieldwork) -> FlowInfo:
    flow_id = fieldwork_id(job.fieldwork_number)
    existing = await client.describe_flow(flow_id)
    attempt = await client.invoke_rpc(flow.read_attempt, flow_id, run_id=existing.run_id)
    if attempt.job != job:
        raise FieldworkConflict(
            f"Fieldwork number {job.fieldwork_number!r} has different job details"
        )
    return existing


async def read_ended_attempt(
    client: AsyncClient, flow: FieldworkFlow, flow_id: str, run_id: str
) -> FieldworkResult | None:
    try:
        latest = await client.describe_flow(flow_id)
        if latest.run_id == run_id:
            if latest.status is FlowStatus.RUNNING:
                return None
            if latest.status is not FlowStatus.COMPLETED:
                return FieldworkResult("failed", reason=latest.status.value)

        # Reuse is only possible after the previous run closes. The released
        # SDK can pin this RPC to the previous run even after reuse.
        attempt = await client.invoke_rpc(flow.read_attempt, flow_id, run_id=run_id)
        return attempt.result or FieldworkResult("failed", reason="closed_without_result")
    except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
        return FieldworkResult("failed", reason="attempt_unavailable")
