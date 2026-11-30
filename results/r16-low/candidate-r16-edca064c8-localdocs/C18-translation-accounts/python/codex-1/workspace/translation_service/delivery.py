from collections.abc import Awaitable, Callable
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

from .models import Delivery

DELIVERY = Attribute("delivery", Delivery)
ADMITTED = Attribute("admitted", bool)
RECEIPT = Channel("admission-receipt", bool)


# dex:group group-id:deliver group-label:"Offer document"
# dex:explanation text:"Offer the document to its assigned account and persistently retry refusals."
class OfferDocument(Step[Delivery]):
    def __init__(self, offer: Callable[[Delivery, str], Awaitable[str]]) -> None:
        self.offer = offer

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(WaitToOffer)

    async def execute(self, context: AsyncContext, input: Delivery) -> StepDecision:
        if not ADMITTED.get(context):
            request_id = f"{context.run_id}:{context.step_execution_id}"
            if await self.offer(input, request_id) != "accepted":
                return go_to(WaitToOffer, input)
            ADMITTED.set(context, True)
        return graceful_complete(input.document.translation_number)


# dex:group group-id:deliver group-label:"Offer document"
# dex:explanation text:"Wait durably for the next offer or an admission receipt."
class WaitToOffer(Step[Delivery]):
    def wait_for(self, context: Context, input: Delivery) -> Wait:
        delay = 3 + sum(input.delivery_id.encode("utf-8")) % 5
        return Wait.any_of(RECEIPT.for_one(), Timer.by_duration(timedelta(seconds=delay)))

    def execute(self, context: Context, input: Delivery) -> StepDecision:
        return go_to(OfferDocument, input)


class DocumentDeliveryFlow(Flow[Delivery]):
    def __init__(self, offer: Callable[[Delivery, str], Awaitable[str]]) -> None:
        self.offer = OfferDocument(offer)
        self.wait = WaitToOffer()

    def get_steps(self) -> StepList[Delivery]:
        return StepList.start_step(self.offer).other_steps(self.wait)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(DELIVERY, ADMITTED, RECEIPT)

    @rpc(is_transactional=True)
    def acknowledge_admission(self, context: Context) -> RPCResult[bool]:
        ADMITTED.set(context, True)
        RECEIPT.publish(context, True)
        return RPCResult(True)
