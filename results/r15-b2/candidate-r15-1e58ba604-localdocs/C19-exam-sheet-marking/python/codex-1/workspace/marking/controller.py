"""Application boundary for scanning stations and marking leads."""

from collections.abc import Awaitable, Callable
from dataclasses import asdict, replace
from hashlib import sha256
from random import uniform
from typing import TypeVar
from uuid import uuid4
import asyncio
import json

import grpc
from dex import (
    AsyncClient, AttributeMapLoad, DexServiceError, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    IdReusePolicy, RPCInvokeOptions, RpcLockConflictError, StartFlowOptions,
)

from .grading import RESULT, GradeAttempt, Sheet
from .session import (
    JOBS, MAX_WAITING, QUEUE, REGRADE_REQUESTS, SESSION, Admission, JobRecord,
    MarkingSession, RegradeRequest, SessionState, grading_number, job_key,
)


T = TypeVar("T")
INACTIVE = (FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError)


def session_id(number: str) -> str:
    return f"marking-session-{sha256(number.encode()).hexdigest()}"


def regrades_id(number: str) -> str:
    return f"marking-regrades-{sha256(number.encode()).hexdigest()}"


def validate_identifier(value: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value.encode()) > 128:
        raise ValueError("Identifiers must be nonblank strings of up to 128 UTF-8 bytes.")
    return value


def validate_sheet(sheet: Sheet) -> None:
    validate_identifier(sheet.sheet_id)
    validate_identifier(sheet.candidate_number)


def session_of(grading_no: str) -> str:
    number, delimiter, suffix = grading_no.rpartition("/")
    if not delimiter or len(suffix) != 64 or any(c not in "0123456789abcdef" for c in suffix):
        raise ValueError("Invalid grading number.")
    return validate_identifier(number)


async def retry_call(operation: Callable[[], Awaitable[T]]) -> T:
    delay = 0.015
    for retries_left in range(20, -1, -1):
        try:
            return await operation()
        except DexServiceError as error:
            transient = isinstance(error, RpcLockConflictError) or error.code in (
                grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.DEADLINE_EXCEEDED,
            )
            if not retries_left or not transient:
                raise
        await asyncio.sleep(uniform(delay / 2, delay))
        delay = min(delay * 2, 0.4)
    raise AssertionError("Unreachable")


class Controller:
    def __init__(self, client: AsyncClient, session: MarkingSession):
        self.client = client
        self.session = session

    async def start(self, number: str, sheets: list[Sheet]) -> dict:
        validate_identifier(number)
        if not 1 <= len(sheets) <= MAX_WAITING:
            raise ValueError(f"The initial batch must contain 1 to {MAX_WAITING} sheets.")
        for sheet in sheets:
            validate_sheet(sheet)
        if len({sheet.sheet_id for sheet in sheets}) != len(sheets):
            raise ValueError("The initial batch contains a duplicate sheet ID.")

        attempts = [
            GradeAttempt(grading_number(number, sheet.sheet_id), "initial", sheet)
            for sheet in sheets
        ]
        batch_key = sha256(json.dumps([asdict(sheet) for sheet in sheets]).encode()).hexdigest()
        state = SessionState(number, waiting=len(sheets), dispatch_pending=True)
        options = StartFlowOptions(
            request_id=f"first-batch-{batch_key}",
            id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True,
        ).with_attribute(SESSION, state)
        for index, attempt in enumerate(attempts):
            options = options.with_attribute(QUEUE, str(index), attempt).with_attribute(
                JOBS, job_key(attempt.grading_number), JobRecord(attempt)
            )

        try:
            run_id = await retry_call(
                lambda: self.client.start_flow(self.session, session_id(number), None, options)
            )
        except FlowAlreadyStartedError:
            return {"status": "session_exists", "session_number": number}
        return {
            "status": "accepted",
            "session_number": number,
            "run_id": run_id,
            "sheets": [
                {"sheet_id": attempt.sheet.sheet_id, "grading_number": attempt.grading_number}
                for attempt in attempts
            ],
        }

    async def submit(self, number: str, sheet: Sheet) -> Admission:
        validate_identifier(number)
        validate_sheet(sheet)
        grading_no = grading_number(number, sheet.sheet_id)
        try:
            return await self._mutate(
                self.session.submit_sheet, session_id(number), sheet,
                JOBS.load(job_key(grading_no)),
            )
        except INACTIVE:
            values = await self._read(session_id(number), SESSION)
            return Admission("not_found" if values is None else "closed")

    async def counts(self, number: str) -> dict:
        validate_identifier(number)
        values = await self._read(session_id(number), SESSION)
        if values is None:
            return {"status": "not_found"}
        state = values[SESSION]
        return {
            "session_number": state.session_number,
            "status": "closed" if state.closed else "open",
            "graded": state.graded,
            "being_graded": state.being_graded,
            "waiting": state.waiting,
            "failed": state.failed,
        }

    async def grading(self, grading_no: str) -> dict:
        number = session_of(grading_no)
        key = JOBS.instance(job_key(grading_no))
        values = await self._read(session_id(number), SESSION, key)
        if values is None or values.get(key) is None:
            return {"status": "not_found", "grading_number": grading_no}

        record = values[key]
        if values[SESSION].closed:
            regrades = await self._read(regrades_id(number), key)
            if regrades is not None and regrades.get(key) is not None:
                record = regrades[key]

        attempt = record.attempt
        result = record.result
        status = "waiting"
        if result is None:
            current = await self._read(attempt.flow_id, RESULT)
            if current is not None:
                result = current.get(RESULT)
                status = "being_graded"
        if result is not None:
            status = "graded" if result.score is not None else "failed"
        return {
            "status": status,
            "grading_number": grading_no,
            "revision": attempt.revision,
            "flow_id": attempt.flow_id,
            **asdict(attempt.sheet),
            "result": asdict(result) if result is not None else None,
        }

    async def regrade(self, grading_no: str, request_id: str) -> Admission:
        number = session_of(grading_no)
        validate_identifier(request_id)
        revision = sha256(json.dumps([grading_no, request_id]).encode()).hexdigest()
        request = RegradeRequest(grading_no, revision)
        key = job_key(grading_no)
        loads = (JOBS.load(key), REGRADE_REQUESTS.load(revision))
        try:
            decision = await self._mutate(
                self.session.regrade_sheet, session_id(number), request, *loads
            )
            if decision.status != "closed":
                return decision
        except INACTIVE:
            pass

        original_key = JOBS.instance(key)
        receipt = REGRADE_REQUESTS.instance(revision)
        values = await self._read(session_id(number), SESSION, original_key, receipt)
        if values is None or values.get(original_key) is None:
            return Admission("not_found", grading_no)
        if values.get(receipt):
            return Admission("accepted", grading_no, revision)
        if not values[SESSION].closed:
            return Admission("session_unavailable", grading_no)

        target = regrades_id(number)
        options = StartFlowOptions(
            request_id="start-regrades",
            id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True,
        ).with_attribute(SESSION, SessionState(number, regrades_only=True, dispatch_pending=True))
        await retry_call(lambda: self.client.start_flow(self.session, target, None, options))
        return await self._mutate(
            self.session.regrade_sheet, target,
            replace(request, original=values[original_key]), *loads,
        )

    async def _mutate(
        self, method: Callable, flow_id: str, payload: Sheet | RegradeRequest,
        *loads: AttributeMapLoad,
    ) -> Admission:
        options = RPCInvokeOptions(
            request_id=uuid4().hex,
            load_attribute_map_instances=loads,
        )
        return await retry_call(
            lambda: self.client.invoke_rpc(method, flow_id, payload, options=options)
        )

    async def _read(self, flow_id: str, *keys):
        try:
            return await self.client.get_attributes(flow_id, *keys)
        except FlowNotFoundError:
            return None
