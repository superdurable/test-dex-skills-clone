import argparse
import asyncio
import json
import random
import sys
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

from dex import (
    DexServiceError,
    FlowAlreadyStartedError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    LongPollTimeoutError,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
)

from .grading import JOB, SCORE
from .models import (
    GRADING_LIMIT,
    WAITING_LIMIT,
    Admission,
    GradingJob,
    SessionState,
    Sheet,
    identifier,
    session_flow_id,
    stable_key,
)
from .runtime import Runtime
from .session import ADMITTED, PROGRESS, STATE


class Controller:
    def __init__(self, runtime: Runtime) -> None:
        self.client = runtime.client
        self.flow = runtime.session
        self.grading_flow_type = runtime.grading.get_flow_type()

    async def _start(
        self, number: str, jobs: list[GradingJob], *, regrading: bool = False
    ) -> str:
        state = SessionState(
            session_number=number,
            regrading=regrading,
            active=jobs[:GRADING_LIMIT],
            waiting=jobs[GRADING_LIMIT:],
        )
        request_id = stable_key(
            "regrading" if regrading else "first-batch",
            *(part for job in jobs for part in (job.operation_id, job.sheet.candidate_number)),
        )
        reuse = IdReusePolicy.ALLOW_IF_NOT_RUNNING if regrading else IdReusePolicy.DISALLOW
        options = StartFlowOptions(
            request_id=request_id,
            ignore_already_started=True,
            id_reuse_policy=reuse,
        ).with_attribute(STATE, state).with_attribute(PROGRESS, state.progress())
        for job in jobs:
            options = options.with_attribute(ADMITTED, job.operation_id, job)
        return await self.client.start_flow(
            self.flow, session_flow_id(number, regrading=regrading), state.active, options
        )

    async def start_session(self, session_number: str, sheets: list[Sheet]) -> dict:
        identifier(session_number)
        if not sheets or len(sheets) > GRADING_LIMIT + WAITING_LIMIT:
            raise ValueError("First batch must contain 1 to 2010 sheets")
        if len({sheet.sheet_id for sheet in sheets}) != len(sheets):
            raise ValueError("First batch contains duplicate sheet IDs")
        jobs = [GradingJob.first(session_number, sheet) for sheet in sheets]
        try:
            run_id = await self._start(session_number, jobs)
        except FlowAlreadyStartedError:
            return {"status": "already_started", "session_number": session_number}
        return {
            "status": "accepted",
            "session_number": session_number,
            "run_id": run_id,
            "grading_numbers": {job.sheet.sheet_id: job.grading_number for job in jobs},
        }

    async def _admit(self, flow_id: str, job: GradingJob) -> Admission | None:
        options = RPCInvokeOptions(
            load_attribute_map_instances=(ADMITTED.load(job.operation_id),),
            request_id=uuid4().hex,
        )
        for attempt in range(12):
            try:
                return await self.client.invoke_rpc(
                    self.flow.admit_sheet, flow_id, job, options=options
                )
            except FlowClosingError:
                return Admission("closed", job.grading_number)
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
                return None
            except RpcLockConflictError:
                if attempt == 11:
                    return Admission("busy", job.grading_number)
                delay = min(0.8, 0.05 * 2**attempt)
                await asyncio.sleep(random.uniform(delay / 2, delay))
        raise AssertionError("Admission retry loop exhausted")

    async def submit_sheet(self, session_number: str, sheet: Sheet) -> Admission:
        job = GradingJob.first(identifier(session_number), sheet)
        flow_id = session_flow_id(session_number)
        result = await self._admit(flow_id, job)
        if result is not None:
            return result
        status = await self.session_status(session_number)
        if status["status"] == "not_found":
            return Admission("session_not_found", job.grading_number)
        drained = await self._is_drained(flow_id, status)
        return Admission("closed" if drained else "session_unavailable", job.grading_number)

    async def _is_drained(self, flow_id: str, status: dict) -> bool:
        if status["status"] == "closed":
            return True
        if status["status"] == "not_found":
            return False
        try:
            result = await self.client.wait_for_flow(
                flow_id, timedelta(seconds=2), run_id=status["run_id"]
            )
        except (LongPollTimeoutError, FlowNotFoundError):
            return False
        return result.status == FlowStatus.COMPLETED

    async def session_status(self, session_number: str, *, regrading: bool = False) -> dict:
        flow_id = session_flow_id(session_number, regrading=regrading)
        try:
            info = await self.client.describe_flow(flow_id)
            values = await self.client.get_attributes(flow_id, PROGRESS, run_id=info.run_id)
        except FlowNotFoundError:
            return {"status": "not_found", "session_number": session_number}
        return {**asdict(values[PROGRESS]), "run_id": info.run_id, "flow_status": info.status.value}

    async def grading_status(self, grading_number: str, run_id: str = "") -> dict:
        identifier(grading_number)
        try:
            info = await self.client.describe_flow(grading_number, run_id=run_id)
            if info.flow_type != self.grading_flow_type:
                return {"status": "not_found", "grading_number": grading_number}
            values = await self.client.get_attributes(
                grading_number, JOB, SCORE, run_id=info.run_id
            )
        except FlowNotFoundError:
            return {"status": "not_found", "grading_number": grading_number}
        job = values[JOB]
        output = {
            "grading_number": grading_number,
            "session_number": job.session_number,
            **asdict(job.sheet),
            "run_id": info.run_id,
            "previous_run_id": job.previous_run_id or None,
            "status": info.status.value,
            "score": values.get(SCORE),
        }
        if info.status == FlowStatus.FAILED:
            result = await self.client.wait_for_flow(
                grading_number, timedelta(seconds=2), run_id=info.run_id
            )
            output["error"] = result.error_message
        return output

    async def regrade(self, grading_number: str, request_id: str) -> Admission:
        identifier(grading_number)
        operation_id = stable_key("regrade", grading_number, identifier(request_id))
        try:
            current = await self.client.describe_flow(grading_number)
            if current.flow_type != self.grading_flow_type:
                return Admission("grading_not_found", grading_number)
            values = await self.client.get_attributes(
                grading_number, JOB, SCORE, run_id=current.run_id
            )
        except FlowNotFoundError:
            return Admission("grading_not_found", grading_number)
        original = values.get(JOB)
        if original is None:
            return Admission("grading_not_found", grading_number)
        if original.operation_id == operation_id:
            return Admission("accepted", grading_number)
        if current.status == FlowStatus.RUNNING:
            return Admission("grading_in_progress", grading_number)

        job = GradingJob(
            original.session_number,
            grading_number,
            original.sheet,
            operation_id,
            current.run_id,
            original.previously_scored or values.get(SCORE) is not None,
        )
        number = job.session_number
        result = await self._admit(session_flow_id(number), job)
        if result is not None and result.status != "closed":
            return result
        status = await self.session_status(number)
        if not await self._is_drained(session_flow_id(number), status):
            return Admission("session_unavailable", grading_number)

        flow_id = session_flow_id(number, regrading=True)
        for _ in range(4):
            result = await self._admit(flow_id, job)
            if result is not None and result.status != "closed":
                return result
            try:
                await self._start(number, [job], regrading=True)
            except FlowAlreadyStartedError:
                continue
            return Admission("accepted", grading_number)
        return Admission("retry_later", grading_number)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Control Dex exam marking")
    commands = parser.add_subparsers(dest="command", required=True)
    start = commands.add_parser("start", help="Open a session with its first batch")
    start.add_argument("session_number")
    start.add_argument("batch", type=Path, help="JSON file containing an array of sheets")
    submit = commands.add_parser("submit", help="Submit a sheet from a scanning station")
    submit.add_argument("session_number")
    submit.add_argument("sheet_id")
    submit.add_argument("candidate_number")
    status = commands.add_parser("session", help="Read session progress")
    status.add_argument("session_number")
    status.add_argument("--regrading", action="store_true", help="Read the latest post-session queue")
    grading = commands.add_parser("grading", help="Look up a grading job")
    grading.add_argument("grading_number")
    grading.add_argument("--run-id", default="", help="Read a previous run by its Dex run ID")
    regrade = commands.add_parser("regrade", help="Queue another scoring run for a grading number")
    regrade.add_argument("grading_number")
    regrade.add_argument("request_id", help="Unique operation ID, reused only to retry this request")
    return parser.parse_args()


async def run(args: argparse.Namespace) -> dict:
    async with Runtime() as runtime, asyncio.timeout(30):
        controller = Controller(runtime)
        if args.command == "start":
            raw = json.loads(args.batch.read_text())
            if not isinstance(raw, list):
                raise ValueError("First batch must be a JSON array")
            return await controller.start_session(args.session_number, [Sheet(**sheet) for sheet in raw])
        if args.command == "submit":
            result = await controller.submit_sheet(
                args.session_number, Sheet(args.sheet_id, args.candidate_number)
            )
            return asdict(result)
        if args.command == "session":
            return await controller.session_status(args.session_number, regrading=args.regrading)
        if args.command == "grading":
            return await controller.grading_status(args.grading_number, args.run_id)
        return asdict(await controller.regrade(args.grading_number, args.request_id))


def main() -> None:
    try:
        output = asyncio.run(run(parse_args()))
    except (DexServiceError, OSError, ValueError, TypeError) as error:
        print(json.dumps({"status": "error", "error": str(error) or type(error).__name__}))
        sys.exit(2)
    print(json.dumps(output))


if __name__ == "__main__":
    main()
