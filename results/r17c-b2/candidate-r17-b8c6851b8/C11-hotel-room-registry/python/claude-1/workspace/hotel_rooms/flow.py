"""RoomFlow: the live record of one guest room, from registration onward."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from dex import (
    AsyncContext, Context, Flow, PersistenceSchema, RetryPolicy, RPCResult, Step,
    StepDecision, StepList, StepOptions, dead_end, go_to, rpc,
)

from . import services
from .model import (
    ALL_ATTRIBUTES, HOUSEKEEPING_NOTES, KEY_CARD_ENCODER_PROFILE, KEY_CARD_LOCK_ID,
    KEY_CARD_SETUP_ID, LAST_CLEANED_AT, RATE_CLASS, REGISTERED, REGISTRATION_NUMBER, REVISION,
    STATUS, STATUS_CLEAN_VACANT, STATUSES, ChangeOutcome, KeyCardResult, RegistrationResult,
    RoomChange, RoomDetails, RoomRef,
)


def _bump_revision(context: Context) -> int:
    revision = REVISION.get(context) + 1
    REVISION.set(context, revision)
    return revision


# dex:group group-id:register group-label:"Registration"
# dex:explanation text:"Ask the property management system for the room's registration number."
class RequestRegistrationNumber(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=2))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RoomDetails
    ) -> StepDecision:
        # The Flow ID is the stable business key: every retry and attempt asks with the same reference.
        number = await services.request_registration_number(
            f"pms-{context.flow_id}", input.hotel_code, input.room_number
        )
        return go_to(
            StoreRegistrationNumber,
            RegistrationResult(input.hotel_code, input.room_number, number),
        )


# dex:group group-id:register group-label:"Registration"
# dex:explanation text:"Save the registration number on the room record."
class StoreRegistrationNumber(Step[RegistrationResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: RegistrationResult) -> StepDecision:
        REGISTRATION_NUMBER.set(context, input.registration_number)
        REGISTERED.set(context, 1)
        _bump_revision(context)
        return go_to(SetUpKeyCards, RoomRef(input.hotel_code, input.room_number))


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Set up the room's lock and card encoder; takes several minutes, no lock held."
class SetUpKeyCards(Step[RoomRef]):
    def get_step_options(self) -> StepOptions:
        # One call may take up to 8 minutes while sending nothing: allow 10 minutes and
        # a heartbeat deadline that covers the whole call. Retries keep the same reference.
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=10),
            execute_retry=RetryPolicy(total_duration=timedelta(hours=6)),
        )

    async def execute(self, context: AsyncContext, input: RoomRef) -> StepDecision:  # type: ignore[override]
        result = await services.set_up_key_cards(
            f"keys-{context.flow_id}", input.hotel_code, input.room_number
        )
        return go_to(StoreKeyCards, result)


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Add the key-card result to the room record."
class StoreKeyCards(Step[KeyCardResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: KeyCardResult) -> StepDecision:
        KEY_CARD_SETUP_ID.set(context, input.setup_id)
        KEY_CARD_LOCK_ID.set(context, input.lock_id)
        KEY_CARD_ENCODER_PROFILE.set(context, input.encoder_profile)
        _bump_revision(context)
        return dead_end()  # the room lives on; the Flow only ends by operator action


class RoomFlow(Flow[RoomDetails]):
    def __init__(self) -> None:
        self.request_registration_number = RequestRegistrationNumber()
        self.store_registration_number = StoreRegistrationNumber()
        self.set_up_key_cards = SetUpKeyCards()
        self.store_key_cards = StoreKeyCards()

    def get_steps(self) -> StepList[RoomDetails]:
        return StepList.start_step(self.request_registration_number).other_steps(
            self.store_registration_number, self.set_up_key_cards, self.store_key_cards
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(*ALL_ATTRIBUTES)

    @rpc(
        timeout=timedelta(seconds=10),
        lock_wait=timedelta(seconds=3),
        lock_attributes=(REVISION.lock(),),
    )
    def change_room(self, context: Context, change: RoomChange) -> RPCResult[ChangeOutcome]:
        """Read-modify-write under the room's lock, so concurrent changes never overwrite each other."""
        revision = REVISION.get(context)
        if change.expected_revision is not None and change.expected_revision != revision:
            return RPCResult(ChangeOutcome(False, revision, "stale: the room changed, try again"))
        if change.status is not None:
            if change.status not in STATUSES:
                return RPCResult(ChangeOutcome(False, revision, f"invalid status {change.status!r}"))
            if change.status == STATUS_CLEAN_VACANT and STATUS.get(context) != STATUS_CLEAN_VACANT:
                LAST_CLEANED_AT.set(context, datetime.now(timezone.utc))
            STATUS.set(context, change.status)
        if change.rate_class is not None:
            RATE_CLASS.set(context, change.rate_class)
        if change.housekeeping_notes is not None:
            HOUSEKEEPING_NOTES.set(context, change.housekeeping_notes)
        return RPCResult(ChangeOutcome(True, _bump_revision(context)))
