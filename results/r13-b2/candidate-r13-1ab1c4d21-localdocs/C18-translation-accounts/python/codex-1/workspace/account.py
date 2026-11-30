from dataclasses import dataclass, field, replace
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Context, DexServiceError, Flow, FlowClosingError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus,
    LongPollTimeoutError, PersistenceSchema, RPCResult, Step, StepDecision,
    StepList, StepMovement, StepOptions, Timer, Wait, dead_end, force_complete,
    go_to, rpc,
)

from models import (
    COORDINATION_RETRY, MAX_RUNNING, MAX_WAITING, TRANSIENT_CODES,
    VENDOR_DEADLINE, Admission, JobRun,
)


@dataclass(frozen=True)
class Intake:
    mode: str = "open"
    waiting: list[JobRun] = field(default_factory=list)
    running: list[JobRun] = field(default_factory=list)


INTAKE = Attribute("intake", Intake)


# dex:group group-id:running group-label:"Running translations"
# dex:explanation text:"Authorize the translation that owns this reserved slot."
class AuthorizeTranslation(Step[JobRun]):
    def __init__(self, services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=COORDINATION_RETRY)

    async def execute(self, context: AsyncContext, input: JobRun) -> StepDecision:
        client = self.services.dex
        try:
            await client.invoke_rpc(
                self.services.translation.authorize,
                input.translation_number,
                run_id=input.run_id,
            )
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
            pass
        return go_to(ObserveTranslation, input)


# dex:group group-id:running group-label:"Running translations"
# dex:explanation text:"Keep the slot until the translation settles."
class ObserveTranslation(Step[JobRun]):
    def __init__(self, services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=COORDINATION_RETRY)

    async def execute(self, context: AsyncContext, input: JobRun) -> StepDecision:
        client = self.services.dex
        try:
            current = await client.describe_flow(input.translation_number)
            if current.run_id == input.run_id and current.status is FlowStatus.RUNNING:
                await client.wait_for_flow(
                    input.translation_number, timeout=timedelta(seconds=20)
                )
            settled = await client.invoke_rpc(
                self.services.translation.is_settled,
                input.translation_number,
                run_id=input.run_id,
            )
        except LongPollTimeoutError:
            return go_to(ObserveTranslation, input)
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
            return go_to(HoldUncertainSlot, input)
        except DexServiceError as error:
            if error.code not in TRANSIENT_CODES:
                raise
            return go_to(RecheckTranslation, input)

        if settled:
            return go_to(ReleaseSlot, input)
        return go_to(HoldUncertainSlot, input)


# dex:group group-id:running group-label:"Running translations"
# dex:explanation text:"Back off when Dex temporarily cannot report the translation outcome."
class RecheckTranslation(Step[JobRun]):
    def wait_for(self, context: Context, input: JobRun) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=3)))

    def execute(self, context: Context, input: JobRun) -> StepDecision:
        return go_to(ObserveTranslation, input)


# dex:group group-id:running group-label:"Running translations"
# dex:explanation text:"Hold an unexpectedly interrupted slot until a possible vendor call has settled."
class HoldUncertainSlot(Step[JobRun]):
    def wait_for(self, context: Context, input: JobRun) -> Wait:
        return Wait.until(Timer.by_duration(VENDOR_DEADLINE))

    def execute(self, context: Context, input: JobRun) -> StepDecision:
        return go_to(ReleaseSlot, input)


# dex:group group-id:running group-label:"Running translations"
# dex:explanation text:"Release this slot and reserve it for the oldest waiting translation while intake is open."
class ReleaseSlot(Step[JobRun]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(INTAKE.lock(),), execute_retry=COORDINATION_RETRY,
        )

    def execute(self, context: Context, input: JobRun) -> StepDecision:
        intake = INTAKE.get(context)
        if input not in intake.running:
            return dead_end()
        running = [job for job in intake.running if job != input]
        if intake.mode == "draining" and not running:
            INTAKE.set(context, Intake(mode="closed"))
            return force_complete()

        if intake.mode == "open" and intake.waiting:
            next_job, *waiting = intake.waiting
            INTAKE.set(context, Intake(waiting=waiting, running=[*running, next_job]))
            return go_to(AuthorizeTranslation, next_job)

        INTAKE.set(context, replace(intake, running=running))
        return dead_end()


# dex:group group-id:intake group-label:"Account intake"
# dex:explanation text:"Shut down an account closed with no reserved translations."
class CloseIdleAccount(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(INTAKE.lock(),), execute_retry=COORDINATION_RETRY,
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        INTAKE.set(context, Intake(mode="closed"))
        return force_complete()


# dex:group group-id:intake group-label:"Account intake"
# dex:explanation text:"Open the account intake."
class OpenIntake(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(INTAKE.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        if INTAKE.get(context) is None:
            INTAKE.set(context, Intake())
        return dead_end()


class VendorAccount(Flow[None]):
    def __init__(self, services):
        self.open_intake = OpenIntake()
        self.authorize_translation = AuthorizeTranslation(services)
        self.observe_translation = ObserveTranslation(services)
        self.recheck_translation = RecheckTranslation()
        self.hold_uncertain_slot = HoldUncertainSlot()
        self.release_slot = ReleaseSlot()
        self.close_idle_account = CloseIdleAccount()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.open_intake).other_steps(
            self.authorize_translation, self.observe_translation,
            self.recheck_translation, self.hold_uncertain_slot,
            self.release_slot, self.close_idle_account,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(INTAKE)

    @rpc(lock_attributes=(INTAKE.lock(),))
    def offer(self, context: Context, job: JobRun) -> RPCResult[Admission]:
        intake = INTAKE.get(context)
        if job in intake.running:
            return RPCResult(Admission("reserved"))
        if intake.mode != "open":
            return RPCResult(Admission("draining"))
        if job in intake.waiting:
            return RPCResult(Admission("queued", context.run_id))
        if len(intake.running) < MAX_RUNNING and not intake.waiting:
            INTAKE.set(context, replace(intake, running=[*intake.running, job]))
            return RPCResult(
                Admission("reserved"), next_steps=(StepMovement.of(AuthorizeTranslation, job),)
            )
        if len(intake.waiting) >= MAX_WAITING:
            return RPCResult(Admission("full"))

        INTAKE.set(context, replace(intake, waiting=[*intake.waiting, job]))
        return RPCResult(Admission("queued", context.run_id))

    @rpc(lock_attributes=(INTAKE.lock(),))
    def withdraw(self, context: Context, job: JobRun) -> RPCResult[bool]:
        intake = INTAKE.get(context)
        if job in intake.waiting:
            waiting = [pending for pending in intake.waiting if pending != job]
            INTAKE.set(context, replace(intake, waiting=waiting))
        return RPCResult(True)

    @rpc(lock_attributes=(INTAKE.lock(),))
    def close_intake(self, context: Context) -> RPCResult[str]:
        intake = INTAKE.get(context)
        if intake.mode != "open":
            return RPCResult(intake.mode)

        INTAKE.set(context, Intake(mode="draining", running=intake.running))
        if intake.running:
            return RPCResult("draining")
        return RPCResult(
            "draining", next_steps=(StepMovement.of(CloseIdleAccount, None),)
        )
