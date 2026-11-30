import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace

from dex import (
    AsyncContext, Attribute, Context, Flow, FlowStatus, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
    dead_end, go_to, go_to_many, rpc,
)

from .models import (
    AccountState, AccountView, DEX_CALL_SECONDS, Delivery, MAX_RUNNING, MAX_WAITING,
    POLL_INTERVAL, VENDOR_WINDOW,
)

STATE = Attribute("account-state", AccountState)


@dataclass(frozen=True)
class TrackedTranslation:
    delivery: Delivery
    run_id: str


def reserve_available(state: AccountState) -> tuple[AccountState, tuple[StepMovement, ...]]:
    if state.intake != "open":
        return state, ()
    count = min(MAX_RUNNING - len(state.running), len(state.waiting))
    if count == 0:
        return state, ()
    starting = state.waiting[:count]
    reservations = {item.document.translation_number: item.delivery_id for item in starting}
    state = replace(state, waiting=state.waiting[count:], running=state.running | reservations)
    return state, tuple(StepMovement.of(StartTranslation, item) for item in starting)


# dex:group group-id:idle group-label:"Initialize intake"
# dex:explanation text:"Leave the newly initialized account idle until its first offer."
class AwaitFirstOffer(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return dead_end()


# dex:group group-id:dispatch group-label:"Dispatch translation"
# dex:explanation text:"Start the independently tracked translation using its reserved slot."
class StartTranslation(Step[Delivery]):
    def __init__(self, start: Callable[[Delivery], Awaitable[str]]) -> None:
        self.start = start

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(WaitToStartTranslation)

    async def execute(self, context: AsyncContext, input: Delivery) -> StepDecision:
        async with asyncio.timeout(DEX_CALL_SECONDS):
            run_id = await self.start(input)
        tracked = TrackedTranslation(input, run_id)
        if not run_id:
            return go_to(ReleaseSlot, tracked)
        return go_to(MonitorTranslation, tracked)


# dex:group group-id:dispatch group-label:"Dispatch translation"
# dex:explanation text:"Retain the slot and retry an unavailable translation start."
class WaitToStartTranslation(Step[Delivery]):
    def wait_for(self, context: Context, input: Delivery) -> Wait:
        return Wait.until(Timer.by_duration(POLL_INTERVAL))

    def execute(self, context: Context, input: Delivery) -> StepDecision:
        return go_to(StartTranslation, input)


# dex:group group-id:monitor group-label:"Monitor translation"
# dex:explanation text:"Check the tracked run for completion before clearing its reservation."
class MonitorTranslation(Step[TrackedTranslation]):
    def __init__(
        self, inspect: Callable[[TrackedTranslation], Awaitable[tuple[FlowStatus | None, bool]]],
    ) -> None:
        self.inspect = inspect

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(WaitToMonitorTranslation)

    def wait_for(self, context: Context, input: TrackedTranslation) -> Wait:
        return Wait.until(Timer.by_duration(POLL_INTERVAL))

    async def execute(self, context: AsyncContext, input: TrackedTranslation) -> StepDecision:
        async with asyncio.timeout(DEX_CALL_SECONDS):
            status, settled = await self.inspect(input)
        if status == FlowStatus.RUNNING:
            return go_to(MonitorTranslation, input)
        if not settled:
            return go_to(HoldUnsettledSlot, input)
        return go_to(ReleaseSlot, input)


# dex:group group-id:monitor group-label:"Monitor translation"
# dex:explanation text:"Retry supervision after Dex becomes available."
class WaitToMonitorTranslation(Step[TrackedTranslation]):
    def execute(self, context: Context, input: TrackedTranslation) -> StepDecision:
        return go_to(MonitorTranslation, input)


# dex:group group-id:monitor group-label:"Monitor translation"
# dex:explanation text:"Keep the slot reserved when a terminal run may have left a live vendor call."
class HoldUnsettledSlot(Step[TrackedTranslation]):
    def wait_for(self, context: Context, input: TrackedTranslation) -> Wait:
        return Wait.until(Timer.by_duration(VENDOR_WINDOW))

    def execute(self, context: Context, input: TrackedTranslation) -> StepDecision:
        return go_to(ReleaseSlot, input)


# dex:group group-id:release group-label:"Release slot"
# dex:explanation text:"Release the completed slot and fill vacancies only while intake is open."
class ReleaseSlot(Step[TrackedTranslation]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: TrackedTranslation) -> StepDecision:
        delivery = input.delivery
        state = STATE.get(context)
        translation_number = delivery.document.translation_number
        if state.running.get(translation_number) != delivery.delivery_id:
            return dead_end()
        running = dict(state.running)
        del running[translation_number]
        intake = "closed" if state.intake == "draining" and not running else state.intake
        state, movements = reserve_available(replace(state, intake=intake, running=running))
        STATE.set(context, state)
        if movements:
            return go_to_many(*movements)
        return dead_end()


class AccountIntakeFlow(Flow[None]):
    def __init__(
        self,
        start: Callable[[Delivery], Awaitable[str]],
        inspect: Callable[[TrackedTranslation], Awaitable[tuple[FlowStatus | None, bool]]],
    ) -> None:
        self.idle = AwaitFirstOffer()
        self.start = StartTranslation(start)
        self.wait_to_start = WaitToStartTranslation()
        self.monitor = MonitorTranslation(inspect)
        self.wait_to_monitor = WaitToMonitorTranslation()
        self.hold = HoldUnsettledSlot()
        self.release = ReleaseSlot()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.idle).other_steps(
            self.start, self.wait_to_start, self.monitor, self.wait_to_monitor,
            self.hold, self.release,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE)

    @rpc(lock_attributes=(STATE.lock(),))
    def offer_document(self, context: Context, input: Delivery) -> RPCResult[str]:
        state = STATE.get(context)
        translation_number = input.document.translation_number
        if state.running.get(translation_number) == input.delivery_id or any(
            item.delivery_id == input.delivery_id for item in state.waiting
        ):
            return RPCResult("accepted")
        if state.intake == "draining":
            return RPCResult("draining")
        if translation_number in state.running or any(
            item.document.translation_number == translation_number for item in state.waiting
        ):
            return RPCResult("busy")

        state, existing_movements = reserve_available(replace(state, intake="open"))
        if len(state.waiting) >= MAX_WAITING:
            return RPCResult("full")
        state, new_movements = reserve_available(replace(state, waiting=[*state.waiting, input]))
        STATE.set(context, state)
        return RPCResult("accepted", next_steps=existing_movements + new_movements)

    @rpc(lock_attributes=(STATE.lock(),))
    def close_intake(self, context: Context) -> RPCResult[AccountView]:
        state = STATE.get(context)
        state = replace(state, intake="draining" if state.running else "closed")
        STATE.set(context, state)
        return RPCResult(AccountView(
            context.flow_id.removeprefix("intake-"), state.intake,
            len(state.waiting), len(state.running),
        ))
