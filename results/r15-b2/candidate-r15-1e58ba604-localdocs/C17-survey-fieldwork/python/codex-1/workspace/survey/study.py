from dataclasses import dataclass
from datetime import timedelta
from hashlib import sha256
from urllib.parse import quote

from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, ChannelMap, Context, Flow,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    PersistenceSchema, RPCInvokeOptions, Step, StepDecision, StepList,
    StepMovement, StepOptions, Timer, Wait, dead_end, go_to, go_to_many,
    graceful_complete,
)

from .fieldwork import (
    Fieldwork, FieldworkConflict, FieldworkFlow, FieldworkResult, StopRequest,
    fieldwork_id, read_ended_attempt, start_fieldwork,
)


STUDY_QUEUE = "survey-studies"


@dataclass(frozen=True)
class Study:
    study_number: str
    questionnaire: str
    kind: str
    panels: list[str]

    @property
    def quorum(self) -> int:
        return len(self.panels) if self.kind == "full" else (len(self.panels) + 1) // 2


@dataclass(frozen=True)
class PanelOutcome:
    panel_id: str
    fieldwork_number: str
    status: str
    response_count: int | None = None
    reason: str = ""


@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: str
    ended_panels: list[PanelOutcome]
    stopped_fieldwork_numbers: list[str]


@dataclass(frozen=True)
class StudyPanel:
    panel_id: str
    fieldwork_number: str


@dataclass(frozen=True)
class ClaimedFieldwork:
    panel: StudyPanel
    run_id: str
    first_check: bool = True
    stop_requested: bool = False


STUDY = Attribute("study", Study)
STUDY_PHASE = Attribute("study-phase", str)
REPORT = Attribute("study-report", StudyReport)
QUORUM_OUTCOMES = Attribute("quorum-outcomes", list[PanelOutcome])
PANEL_OUTCOMES = Channel("panel-outcomes", PanelOutcome)
STOP_BRANCH = ChannelMap("stop-branch", bool)


def study_id(number: str) -> str:
    return "study-" + quote(number, safe="")


def panel_key(panel_id: str) -> str:
    return sha256(panel_id.encode()).hexdigest()


def fieldwork_number(study_number: str, panel_id: str) -> str:
    study_part = quote(study_number, safe="").replace("-", "%2D")
    panel_part = quote(panel_id, safe="").replace("-", "%2D")
    return f"FW-{study_part}-{panel_part}"


def publish_outcome(
    context: Context, panel: StudyPanel, result: FieldworkResult
) -> None:
    if result.status == "completed":
        status = "completed"
    elif result.status == "stopped" and result.stopped_by_study == context.run_id:
        status = "stopped_by_study"
    else:
        status = "failed"
    PANEL_OUTCOMES.publish(context, PanelOutcome(
        panel.panel_id, panel.fieldwork_number, status, result.response_count,
        result.reason or (result.status if status == "failed" else ""),
    ))


def save_report(context: Context, study: Study, outcomes: list[PanelOutcome]) -> StudyReport:
    positions = {panel: index for index, panel in enumerate(study.panels)}
    ordered = sorted(outcomes, key=lambda item: positions[item.panel_id])
    report = StudyReport(
        study.study_number,
        study.kind,
        [item for item in ordered if item.status != "stopped_by_study"],
        [item.fieldwork_number for item in ordered if item.status == "stopped_by_study"],
    )
    REPORT.set(context, report)
    STUDY_PHASE.set(context, "closed")
    return report


# dex:group group-id:launch group-label:"Launch panel fieldwork"
# dex:explanation text:"Schedule a durable fieldwork branch for each listed panel."
class LaunchStudy(Step[Study]):
    def execute(self, context: Context, input: Study) -> StepDecision:
        movements = [
            StepMovement.of(StartPanelFieldwork, StudyPanel(
                panel, fieldwork_number(input.study_number, panel)
            ))
            for panel in input.panels
        ]
        STUDY_PHASE.set(context, "fieldwork")
        return go_to_many(StepMovement.of(WaitForQuorum, input), *movements)


# dex:group group-id:launch group-label:"Launch panel fieldwork"
# dex:explanation text:"Start or claim the independently tracked run for this panel."
class StartPanelFieldwork(Step[StudyPanel]):
    def __init__(self, fieldwork: FieldworkFlow) -> None:
        self.fieldwork = fieldwork
        self.client: AsyncClient

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(RetryPanelLaunch)

    async def execute(self, context: AsyncContext, input: StudyPanel) -> StepDecision:
        job = Fieldwork(input.fieldwork_number, input.panel_id, STUDY.get(context).questionnaire)
        try:
            run_id = await start_fieldwork(
                self.client, self.fieldwork, job, f"study-{context.run_id}", start_if_ended=True,
            )
        except FieldworkConflict:
            publish_outcome(context, input, FieldworkResult("failed", reason="identity_conflict"))
            return dead_end()
        return go_to(FollowPanelFieldwork, ClaimedFieldwork(input, run_id))


# dex:group group-id:launch group-label:"Launch panel fieldwork"
# dex:explanation text:"Retry a launch whose acceptance Dex could not confirm."
class RetryPanelLaunch(Step[StudyPanel]):
    def wait_for(self, context: Context, input: StudyPanel) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: StudyPanel) -> StepDecision:
        return go_to(StartPanelFieldwork, input)


# dex:group group-id:track group-label:"Track claimed runs"
# dex:explanation text:"Read the claimed run's outcome or relay the study's stop request."
class FollowPanelFieldwork(Step[ClaimedFieldwork]):
    def __init__(self, fieldwork: FieldworkFlow, poll_interval: timedelta) -> None:
        self.fieldwork = fieldwork
        self.poll_interval = poll_interval
        self.client: AsyncClient

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(RetryPanelFollow)

    def wait_for(self, context: Context, input: ClaimedFieldwork) -> Wait:
        delay = timedelta(0) if input.first_check else self.poll_interval
        if input.stop_requested:
            return Wait.until(Timer.by_duration(delay))
        return Wait.any_of(
            STOP_BRANCH.for_one(panel_key(input.panel.panel_id)), Timer.by_duration(delay)
        )

    async def execute(
        self, context: AsyncContext, input: ClaimedFieldwork
    ) -> StepDecision:
        flow_id = fieldwork_id(input.panel.fieldwork_number)
        outcome = await read_ended_attempt(self.client, self.fieldwork, flow_id, input.run_id)
        if outcome is not None:
            publish_outcome(context, input.panel, outcome)
            return dead_end()

        stop_requested = input.stop_requested
        if not stop_requested and STUDY_PHASE.get(context) == "stopping_fieldwork":
            try:
                await self.client.invoke_rpc(
                    self.fieldwork.request_stop, flow_id, StopRequest("quick_study", context.run_id),
                    run_id=input.run_id, options=RPCInvokeOptions(request_id=f"stop-{context.run_id}"),
                )
            except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
                # The run closed between the read and the stop. Reconcile its outcome.
                pass
            stop_requested = True
        return go_to(FollowPanelFieldwork, ClaimedFieldwork(
            input.panel, input.run_id, first_check=False, stop_requested=stop_requested
        ))


# dex:group group-id:track group-label:"Track claimed runs"
# dex:explanation text:"Resume reconciliation after Dex exhausts the current follow attempt."
class RetryPanelFollow(Step[ClaimedFieldwork]):
    def wait_for(self, context: Context, input: ClaimedFieldwork) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: ClaimedFieldwork) -> StepDecision:
        return go_to(FollowPanelFieldwork, input)


# dex:group group-id:close group-label:"Close the study"
# dex:explanation text:"Collect the required panel outcomes and signal remaining branches of a quick study."
class WaitForQuorum(Step[Study]):
    def wait_for(self, context: Context, input: Study) -> Wait:
        return Wait.until(PANEL_OUTCOMES.for_n(input.quorum))

    def execute(self, context: Context, input: Study) -> StepDecision:
        outcomes = list(PANEL_OUTCOMES.results(context))
        if input.kind == "full":
            return graceful_complete(save_report(context, input, outcomes))

        ended = {item.panel_id for item in outcomes}
        for panel in input.panels:
            if panel not in ended:
                STOP_BRANCH.publish(context, panel_key(panel), True)
        STUDY_PHASE.set(context, "stopping_fieldwork")
        QUORUM_OUTCOMES.set(context, outcomes)
        return go_to(ConfirmQuickStops, input)


# dex:group group-id:close group-label:"Close the study"
# dex:explanation text:"Publish the report after the remaining branches confirm their final outcomes."
class ConfirmQuickStops(Step[Study]):
    def wait_for(self, context: Context, input: Study) -> Wait:
        return Wait.until(PANEL_OUTCOMES.for_n(len(input.panels) - input.quorum))

    def execute(self, context: Context, input: Study) -> StepDecision:
        outcomes = QUORUM_OUTCOMES.get(context) + list(PANEL_OUTCOMES.results(context))
        return graceful_complete(save_report(context, input, outcomes))


class StudyFlow(Flow[Study]):
    def __init__(self, fieldwork: FieldworkFlow, poll_interval: timedelta) -> None:
        self.launch = LaunchStudy()
        self.start_panel = StartPanelFieldwork(fieldwork)
        self.follow_panel = FollowPanelFieldwork(fieldwork, poll_interval)
        self.retry_launch = RetryPanelLaunch()
        self.retry_follow = RetryPanelFollow()
        self.quorum = WaitForQuorum()
        self.confirm_stops = ConfirmQuickStops()

    def bind_client(self, client: AsyncClient) -> None:
        self.start_panel.client = client
        self.follow_panel.client = client

    def get_steps(self) -> StepList[Study]:
        return StepList.start_step(self.launch).other_steps(
            self.start_panel, self.follow_panel, self.retry_launch, self.retry_follow,
            self.quorum, self.confirm_stops,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STUDY, STUDY_PHASE, REPORT, QUORUM_OUTCOMES, PANEL_OUTCOMES, STOP_BRANCH
        )
