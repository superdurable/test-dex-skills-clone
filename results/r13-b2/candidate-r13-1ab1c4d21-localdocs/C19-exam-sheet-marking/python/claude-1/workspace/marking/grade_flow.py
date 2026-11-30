"""One sheet's grading job. Its Flow ID is the grading number."""
import asyncio
import json
import os
import urllib.error
import urllib.request
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Context, Flow, FlowAlreadyStartedError, FlowClosingError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, PersistenceSchema,
    RPCInvokeOptions, RetryPolicy, Step, StepDecision, StepList, StepOptions,
    go_to, graceful_complete,
)

from .models import GradeOutcome, GradeRequest

REQUEST = Attribute("grade-request", GradeRequest)
OUTCOME = Attribute("grade-outcome", GradeOutcome)

# One scoring call answers within an hour.
SCORING_HTTP_TIMEOUT_S = 65 * 60


def _post_score(req: GradeRequest, grading_number: str) -> tuple[int, dict]:
    base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    body = json.dumps({
        "grading_number": grading_number,
        "sheet_id": req.sheet_id,
        "candidate_number": req.candidate_number,
    }).encode()
    http = urllib.request.Request(
        f"{base}/scoring/scores", data=body, method="POST",
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(http, timeout=SCORING_HTTP_TIMEOUT_S) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            payload = json.loads(e.read() or b"{}")
        except ValueError:
            payload = {}
        return e.code, payload


# dex:group group-id:scoring group-label:"Scoring"
# dex:explanation text:"Call the scoring service once for the sheet and record the score."
class ScoreSheet(Step[GradeRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=80),
            heartbeat_timeout=timedelta(minutes=2),
        ).on_execute_failure_proceed_to(ScoreFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradeRequest
    ) -> StepDecision:
        # The grading number (Flow ID) is stable across retries and time travel.
        call = asyncio.create_task(asyncio.to_thread(_post_score, input, context.flow_id))
        try:
            while not call.done():
                await asyncio.wait({call}, timeout=30)
                await context.heartbeat()
        except asyncio.CancelledError:
            call.cancel()
            raise
        status, payload = call.result()
        if status == 200 and "score" in payload:
            outcome = GradeOutcome(input.sheet_id, context.run_id, "graded", int(payload["score"]))
            OUTCOME.set(context, outcome)
            return go_to(ReportOutcome, outcome)
        if 400 <= status < 500 and status not in (408, 425, 429):
            # Confirmed permanent error: do not burn the retry budget.
            outcome = GradeOutcome(input.sheet_id, context.run_id, "failed", 0,
                                   f"scoring rejected sheet: HTTP {status} {payload.get('error', '')}")
            OUTCOME.set(context, outcome)
            return go_to(ReportOutcome, outcome)
        raise RuntimeError(f"scoring service returned HTTP {status}: {payload}")


# dex:group group-id:scoring group-label:"Scoring"
# dex:explanation text:"Scoring kept failing; record the sheet as failed."
class ScoreFailed(Step[GradeRequest]):
    def execute(self, context: Context, input: GradeRequest) -> StepDecision:
        err = context.recovery_error
        outcome = GradeOutcome(input.sheet_id, context.run_id, "failed", 0,
                               err.detail if err is not None else "scoring failed")
        OUTCOME.set(context, outcome)
        return go_to(ReportOutcome, outcome)


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"Tell the owning marking session that this sheet is done."
class ReportOutcome(Step[GradeOutcome]):
    def __init__(self, deps) -> None:
        self._deps = deps

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(maximum_attempts=20))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradeOutcome
    ) -> StepDecision:
        req = REQUEST.get(context)
        session = self._deps.session_flow
        try:
            await self._deps.client.invoke_rpc(
                session.record_grade, req.session_flow_id, input,
                options=RPCInvokeOptions(request_id=f"report:{context.flow_id}:{context.run_id}"),
            )
        except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
            pass  # session already ended (e.g. a later regrade): the grade stays on this job
        return graceful_complete(input)


class GradeSheetFlow(Flow[GradeRequest]):
    def __init__(self, deps) -> None:
        self.score_sheet = ScoreSheet()
        self.score_failed = ScoreFailed()
        self.report_outcome = ReportOutcome(deps)

    def get_steps(self) -> StepList[GradeRequest]:
        return StepList.start_step(self.score_sheet).other_steps(
            self.score_failed, self.report_outcome)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(REQUEST, OUTCOME)
