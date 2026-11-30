"""Durable incident process; external operations are injected fixed stubs."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (AsyncContext, Attribute, Context, Flow, PersistenceSchema, RetryPolicy,
                 Step, StepDecision, StepList, StepOptions, go_to, graceful_complete)
from services import Crew, Location, dispatch, geocode, nearest_stations, request_crew

@dataclass(frozen=True)
class Incident:
    incident_number: str
    address: str

LOCATION = Attribute("location", Location)
CREWS = Attribute("crews", list[Crew])
DISPATCHED = Attribute("dispatched", list[Crew])
STATUS = Attribute("status", str)

async def _cancel_remaining(tasks: set[asyncio.Task]) -> None:
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)

async def _geocode_with_retries(provider: str, address: str) -> Location:
    for attempt in range(3):
        try:
            return await asyncio.wait_for(geocode(provider, address), 300)
        except (Exception,) as exc:
            if attempt == 2:
                raise exc
    raise RuntimeError("unreachable")

def _options() -> StepOptions:
    return StepOptions(execute_method_timeout=timedelta(minutes=6),
                       heartbeat_timeout=timedelta(minutes=6),
                       execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=20)))

# dex:group group-id:location group-label:"Locate address"
# dex:explanation text:"Race three geocoders and retain the first successful location."
class LocateAddress(Step[Incident]):
    def get_step_options(self) -> StepOptions:
        return _options()

    async def execute(self, context: AsyncContext, input: Incident) -> StepDecision:  # type: ignore[override]
        pending = {asyncio.create_task(_geocode_with_retries(p, input.address)) for p in ("north", "east", "west")}
        try:
            while pending:
                done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    try:
                        location = task.result()
                    except Exception:
                        continue
                    await _cancel_remaining(pending)
                    # Retrieve any simultaneous results, including exceptions.
                    await asyncio.gather(*done, return_exceptions=True)
                    LOCATION.set(context, location)
                    STATUS.set(context, "located")
                    return go_to(RequestCrews, input)
            raise RuntimeError("all geocoders failed")
        finally:
            await _cancel_remaining(pending)

# dex:group group-id:crews group-label:"Select crews"
# dex:explanation text:"Request the five nearest stations and retain the first two answers."
class RequestCrews(Step[Incident]):
    def get_step_options(self) -> StepOptions:
        return _options()

    async def execute(self, context: AsyncContext, input: Incident) -> StepDecision:  # type: ignore[override]
        location = LOCATION.get(context)
        if location is None:
            raise RuntimeError("location is missing")
        stations = nearest_stations(location)
        if len(stations) != 5 or len(set(stations)) != 5:
            raise ValueError("exactly five distinct stations are required")
        tasks = [asyncio.create_task(asyncio.wait_for(request_crew(s), 300)) for s in stations]
        selected: list[Crew] = []
        try:
            for finished in asyncio.as_completed(tasks):
                selected.append(await finished)
                if len(selected) == 2:
                    break
        finally:
            await _cancel_remaining(set(tasks))
        CREWS.set(context, selected)
        STATUS.set(context, "crews selected")
        return go_to(DispatchCrews, input)

# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Dispatch both selected crews with stable deduplication references."
class DispatchCrews(Step[Incident]):
    def get_step_options(self) -> StepOptions:
        return _options()

    async def execute(self, context: AsyncContext, input: Incident) -> StepDecision:  # type: ignore[override]
        location, crews = LOCATION.get(context), CREWS.get(context)
        if location is None or crews is None or len(crews) != 2:
            raise RuntimeError("selected location or crews missing")
        for crew in crews:
            reference = f"{len(input.incident_number)}:{input.incident_number}:{crew.station}"
            await asyncio.wait_for(dispatch(crew, location, reference), 300)
        DISPATCHED.set(context, crews)
        STATUS.set(context, "dispatched")
        return graceful_complete("dispatched")

class AmbulanceDispatch(Flow[Incident]):
    def __init__(self) -> None:
        self.locate = LocateAddress()
        self.request = RequestCrews()
        self.dispatch = DispatchCrews()

    def get_steps(self) -> StepList[Incident]:
        return StepList.start_step(self.locate).other_steps(self.request, self.dispatch)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(LOCATION, CREWS, DISPATCHED, STATUS)
