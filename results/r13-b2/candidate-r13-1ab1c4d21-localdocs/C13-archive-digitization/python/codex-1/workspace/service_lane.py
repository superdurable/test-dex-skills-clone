import asyncio
from datetime import timedelta

import httpx
from dex import (
    AsyncContext,
    Channel,
    Context,
    Flow,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    PersistenceSchema,
    RPCInvokeOptions,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    go_to,
    rpc,
)

from domain import DEX_RETRY, ArchiveLinks, BoxResult, BoxWork

QUEUE = Channel("boxes", BoxWork)
COOLDOWN = timedelta(minutes=1)
BOX_ATTEMPT_TIMEOUT = timedelta(minutes=23)


# dex:group group-id:admission group-label:"Admit a box"
# dex:explanation text:"Wait for a box and reserve it only if its collection still allows it."
class TakeBox(Step[None]):
    def __init__(self, links: ArchiveLinks) -> None:
        self.links = links

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=DEX_RETRY)

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(QUEUE.for_one())

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        work = QUEUE.results(context)[0]
        try:
            admitted = await self.links.client.invoke_rpc(
                self.links.collection.admit_box, work.flow_id, work
            )
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            admitted = False
        if admitted:
            return go_to(ProcessBox, work)
        return go_to(TakeBox, None)


# dex:group group-id:processing group-label:"Process a box"
# dex:explanation text:"Send the reserved box to the provider using its stable reference."
class ProcessBox(Step[BoxWork]):
    def __init__(self, provider: httpx.AsyncClient | None) -> None:
        self.provider = provider

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=BOX_ATTEMPT_TIMEOUT,
            heartbeat_timeout=BOX_ATTEMPT_TIMEOUT,
        ).on_execute_failure_proceed_to(RetryBox)

    async def execute(self, context: AsyncContext, input: BoxWork) -> StepDecision:
        if self.provider is None:
            raise RuntimeError("provider HTTP client is required on the Worker")

        async with asyncio.timeout(22 * 60):
            response = await self.provider.post(
                f"{input.service.value}/boxes",
                json={
                    "reference": input.reference,
                    "collection_id": input.collection_id,
                    "box_number": input.box_number,
                },
            )

        if 400 <= response.status_code < 500 and response.status_code not in (408, 425):
            try:
                detail = response.json().get("error", "")
            except (ValueError, AttributeError):
                detail = ""
            error = f"HTTP {response.status_code}: {str(detail)[:500]}"
            return go_to(ReportBox, BoxResult(input, error))

        response.raise_for_status()
        result = response.json()
        if (
            not isinstance(result, dict)
            or result.get("collection_id") != input.collection_id
            or result.get("box_number") != input.box_number
            or not result.get("job_number")
        ):
            raise ValueError("provider response did not identify the requested box")

        return go_to(ReportBox, BoxResult(input))


# dex:group group-id:processing group-label:"Process a box"
# dex:explanation text:"Retry an unresolved provider request with the original reference."
class RetryBox(Step[BoxWork]):
    def wait_for(self, context: Context, input: BoxWork) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: BoxWork) -> StepDecision:
        return go_to(ProcessBox, input)


# dex:group group-id:report group-label:"Report the result"
# dex:explanation text:"Checkpoint the provider outcome on the collection Flow."
class ReportBox(Step[BoxResult]):
    def __init__(self, links: ArchiveLinks) -> None:
        self.links = links

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=DEX_RETRY)

    async def execute(self, context: AsyncContext, input: BoxResult) -> StepDecision:
        work = input.work
        try:
            await self.links.client.invoke_rpc(
                self.links.collection.report_box,
                work.flow_id,
                input,
                options=RPCInvokeOptions(request_id=work.request_id("report")),
            )
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            # The report may have committed and closed the collection before the reply.
            pass
        return go_to(Cooldown, None)


# dex:group group-id:cooldown group-label:"Provider cooldown"
# dex:explanation text:"Wait a full minute before reserving another box for this customer."
class Cooldown(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(COOLDOWN))

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(TakeBox, None)


class ArchiveServiceQueue(Flow[None]):
    def __init__(self, links: ArchiveLinks, provider: httpx.AsyncClient | None) -> None:
        self.take_box = TakeBox(links)
        self.process_box = ProcessBox(provider)
        self.retry_box = RetryBox()
        self.report_box = ReportBox(links)
        self.cooldown = Cooldown()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.take_box).other_steps(
            self.process_box, self.retry_box, self.report_box, self.cooldown
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(QUEUE)

    @rpc(is_transactional=True)
    def enqueue_box(self, context: Context, work: BoxWork) -> RPCResult[None]:
        if context.flow_id != work.service.queue_id:
            raise ValueError("box is addressed to the wrong service queue")
        QUEUE.publish(context, work)
        return RPCResult(None)
