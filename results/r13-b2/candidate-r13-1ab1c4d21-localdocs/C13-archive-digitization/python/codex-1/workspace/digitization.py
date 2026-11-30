from dataclasses import dataclass, replace

from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RPCInvokeOptions,
    RPCResult,
    StartFlowOptions,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    dead_end,
    go_to_many,
    graceful_complete,
    rpc,
)

from domain import (
    DEX_RETRY,
    ArchiveLinks,
    BoxResult,
    BoxWork,
    Phase,
    Service,
    collection_flow_id,
)


@dataclass(frozen=True)
class Collection:
    collection_id: str
    box_count: int

    def __post_init__(self) -> None:
        if not self.collection_id.strip():
            raise ValueError("collection ID must be nonempty")
        if not 1 <= self.box_count <= 2000:
            raise ValueError("box count must be between 1 and 2000")

    @property
    def flow_id(self) -> str:
        return collection_flow_id(self.collection_id)


@dataclass(frozen=True)
class Progress:
    boxes_done: int = 0
    phase: Phase = Phase.QUEUED
    error: str = ""


@dataclass(frozen=True)
class DigitizationState:
    collection: Collection
    ocr: Progress = Progress()
    color_correction: Progress = Progress()
    stop_requested: bool = False

    @property
    def ended(self) -> bool:
        return self.ocr.phase.terminal and self.color_correction.phase.terminal

    def progress(self, service: Service) -> Progress:
        return self.ocr if service is Service.OCR else self.color_correction

    def with_progress(self, service: Service, progress: Progress) -> "DigitizationState":
        if service is Service.OCR:
            return replace(self, ocr=progress)
        return replace(self, color_correction=progress)


STATE = Attribute("digitization-state", DigitizationState)


# dex:group group-id:launch group-label:"Launch digitization"
# dex:explanation text:"Queue the first box for OCR and color correction independently."
class StartDigitization(Step[Collection]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: Collection) -> StepDecision:
        if STATE.get(context) is None:
            STATE.set(context, DigitizationState(input))
        return go_to_many(
            StepMovement.of(QueueCollectionBox, Service.OCR),
            StepMovement.of(QueueCollectionBox, Service.COLOR),
        )


# dex:group group-id:queue group-label:"Queue a box"
# dex:explanation text:"Send the next box to its service queue."
class QueueCollectionBox(Step[Service]):
    def __init__(self, links: ArchiveLinks) -> None:
        self.links = links

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=DEX_RETRY)

    async def execute(self, context: AsyncContext, input: Service) -> StepDecision:
        state = STATE.get(context)
        progress = state.progress(input)
        if progress.phase is not Phase.QUEUED:
            return dead_end()

        queue_id = input.queue_id
        if progress.boxes_done == 0:
            await self.links.client.start_flow(
                self.links.queue,
                queue_id,
                None,
                StartFlowOptions(request_id=queue_id, ignore_already_started=True),
            )

        work = BoxWork(
            state.collection.collection_id,
            context.flow_id,
            context.run_id,
            input,
            progress.boxes_done + 1,
        )
        await self.links.client.invoke_rpc(
            self.links.queue.enqueue_box,
            queue_id,
            work,
            options=RPCInvokeOptions(request_id=work.request_id("enqueue")),
        )
        return dead_end()


# dex:group group-id:finish group-label:"Finish digitization"
# dex:explanation text:"Close the collection after both kinds of work have reached their final state."
class FinishDigitization(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(STATE.get(context))


def stop_queued(progress: Progress) -> Progress:
    if progress.phase is Phase.QUEUED:
        return replace(progress, phase=Phase.STOPPED)
    return progress


class CollectionDigitization(Flow[Collection]):
    def __init__(self, links: ArchiveLinks) -> None:
        self.start_digitization = StartDigitization()
        self.queue_box = QueueCollectionBox(links)
        self.finish_digitization = FinishDigitization()

    def get_steps(self) -> StepList[Collection]:
        return StepList.start_step(self.start_digitization).other_steps(
            self.queue_box, self.finish_digitization
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE)

    @rpc(lock_attributes=(STATE.lock(),))
    def request_stop(self, context: Context) -> RPCResult[bool]:
        state = STATE.get(context)
        if state.ended or state.stop_requested:
            return RPCResult(state.stop_requested)

        state = replace(
            state,
            stop_requested=True,
            ocr=stop_queued(state.ocr),
            color_correction=stop_queued(state.color_correction),
        )
        STATE.set(context, state)
        if state.ended:
            return RPCResult(True, next_steps=(StepMovement.of(FinishDigitization, None),))
        return RPCResult(True)

    @rpc(lock_attributes=(STATE.lock(),))
    def admit_box(self, context: Context, work: BoxWork) -> RPCResult[bool]:
        state = STATE.get(context)
        progress = state.progress(work.service)
        if work.run_id != context.run_id or work.box_number != progress.boxes_done + 1:
            return RPCResult(False)
        # Reconcile an admission whose response was lost, even during a stop.
        if progress.phase is Phase.PROCESSING:
            return RPCResult(True)
        if state.stop_requested or progress.phase is not Phase.QUEUED:
            return RPCResult(False)

        progress = replace(progress, phase=Phase.PROCESSING)
        STATE.set(context, state.with_progress(work.service, progress))
        return RPCResult(True)

    @rpc(lock_attributes=(STATE.lock(),))
    def report_box(self, context: Context, result: BoxResult) -> RPCResult[None]:
        work = result.work
        state = STATE.get(context)
        progress = state.progress(work.service)
        if (
            work.run_id != context.run_id
            or progress.phase is not Phase.PROCESSING
            or work.box_number != progress.boxes_done + 1
        ):
            return RPCResult(None)

        if result.error:
            progress = Progress(progress.boxes_done, Phase.FAILED, result.error)
        elif work.box_number == state.collection.box_count:
            progress = Progress(work.box_number, Phase.COMPLETED)
        elif state.stop_requested:
            progress = Progress(work.box_number, Phase.STOPPED)
        else:
            progress = Progress(work.box_number)

        state = state.with_progress(work.service, progress)
        STATE.set(context, state)
        if state.ended:
            return RPCResult(None, next_steps=(StepMovement.of(FinishDigitization, None),))
        if progress.phase is Phase.QUEUED:
            return RPCResult(None, next_steps=(StepMovement.of(QueueCollectionBox, work.service),))
        return RPCResult(None)
