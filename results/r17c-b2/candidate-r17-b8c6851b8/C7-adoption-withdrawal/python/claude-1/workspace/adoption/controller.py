"""Minimal controller: starts applications, triggers every user action, reads state.

Library use:  controller = AdoptionController(app.client, app.visit_flow, app.application_flow)
CLI (client only; run `python -m adoption.app` for the Worker):
  python -m adoption.controller apply  APP-1 "Ada Lovelace" "Rex"
  python -m adoption.controller decide APP-1 approve|decline [counselor] [note]
  python -m adoption.controller withdraw APP-1 [reason]
  python -m adoption.controller state APP-1
  python -m adoption.controller start-visit HV-9 | visit HV-9 | stop-visit HV-9
"""
import asyncio
import sys
from dataclasses import asdict, dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError, IdReusePolicy,
    RpcLockConflictError, StartFlowOptions, open_blob_cache,
)

from . import visit_service
from .application import (
    APPLICATION, DECISION, HOME_VISIT, STATUS, STOPPED_VISIT, VISIT_NUMBER, VISIT_OUTCOME,
    VISIT_RUN_ID, WITHDRAW_REASON, ActionOutcome, Application, CounselorDecision, Withdrawal,
    AdoptionApplicationFlow, visit_number_for,
)
from .home_visit import (
    VISIT_RESULT, VISIT_STATUS, HomeVisitFlow, VisitRequest, start_home_visit,
)


@dataclass(frozen=True)
class ApplicationState:
    application_number: str
    status: str                 # home_visit | awaiting_decision | approved | declined | withdrawn
    applicant: str
    animal: str
    visit_number: str
    visit_outcome: str          # pass | fail | cancelled | timed_out | lost | conflict | ""
    stopped_visit_number: str   # set after a withdrawal that stopped a running visit
    counselor: str
    withdraw_reason: str


@dataclass(frozen=True)
class HomeVisitState:
    visit_number: str
    flow_status: str
    service_status: str
    result: str


class AdoptionController:
    def __init__(self, client: AsyncClient, visit_flow: HomeVisitFlow,
                 application_flow: AdoptionApplicationFlow) -> None:
        self.client = client
        self.visit_flow = visit_flow
        self.application_flow = application_flow

    # --- applications -------------------------------------------------
    async def start_application(self, application_number: str, applicant: str, animal: str) -> str:
        app = Application(application_number, applicant, animal)
        options = (
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                request_id=f"apply:{application_number}",
                ignore_already_started=True,  # a resend of the same submission is harmless
            )
            .with_attribute(STATUS, HOME_VISIT)
            .with_attribute(APPLICATION, app)
            .with_attribute(VISIT_NUMBER, visit_number_for(application_number))
        )
        return await self.client.start_flow(self.application_flow, application_number, app, options)

    async def _action(self, method, application_number: str, payload) -> ActionOutcome:
        delay = 0.2
        for _ in range(8):
            try:
                return await self.client.invoke_rpc(method, application_number, payload)
            except RpcLockConflictError:
                await asyncio.sleep(delay)
                delay = min(delay * 2, 2)
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                # Closed run: the decision (or withdrawal) is already final, nothing changes.
                state = await self.get_state(application_number)
                return ActionOutcome(False, state.status, "application is already closed")
        raise TimeoutError("application is busy, try again")

    async def decide(self, application_number: str, approve: bool, counselor: str = "",
                     note: str = "") -> ActionOutcome:
        return await self._action(self.application_flow.decide, application_number,
                                  CounselorDecision(approve, counselor, note))

    async def withdraw(self, application_number: str, reason: str = "") -> ActionOutcome:
        return await self._action(self.application_flow.withdraw, application_number,
                                  Withdrawal(reason))

    async def get_state(self, application_number: str) -> ApplicationState:
        v = await self.client.get_attributes(
            application_number, STATUS, APPLICATION, VISIT_NUMBER, VISIT_OUTCOME,
            STOPPED_VISIT, DECISION, WITHDRAW_REASON,
        )
        app = v.get(APPLICATION)
        decision = v.get(DECISION)
        return ApplicationState(
            application_number, v.get(STATUS, ""), app.applicant if app else "",
            app.animal if app else "", v.get(VISIT_NUMBER, ""), v.get(VISIT_OUTCOME, ""),
            v.get(STOPPED_VISIT, ""), decision.counselor if decision else "",
            v.get(WITHDRAW_REASON, ""),
        )

    async def wait_for_status(self, application_number: str, wanted: set[str],
                              timeout: float = 120.0) -> ApplicationState:
        loop = asyncio.get_running_loop()
        end = loop.time() + timeout
        while True:
            state = await self.get_state(application_number)
            if state.status in wanted or loop.time() > end:
                return state
            await asyncio.sleep(0.5)

    # --- home visits (also started directly, e.g. by partner shelters) ---
    async def start_visit(self, visit_number: str, application_number: str = "",
                          applicant: str = "", animal: str = "") -> str:
        request = VisitRequest(visit_number, application_number, applicant, animal)
        return await start_home_visit(self.client, self.visit_flow, request,
                                      f"direct:{visit_number}:{application_number}")

    async def get_visit(self, visit_number: str) -> HomeVisitState:
        info = await self.client.describe_flow(visit_number)
        v = await self.client.get_attributes(visit_number, VISIT_STATUS, VISIT_RESULT,
                                             run_id=info.run_id)
        return HomeVisitState(visit_number, info.status.value, v.get(VISIT_STATUS, ""),
                              v.get(VISIT_RESULT, ""))

    async def stop_visit(self, visit_number: str) -> None:
        try:
            await self.client.stop_flow(visit_number)
        except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
            pass
        await visit_service.cancel_visit(visit_number)


async def _main(argv: list[str]) -> None:
    from .app import SERVER_ADDRESS
    from .application import AdoptionApplicationFlow as AF
    from dex import Registry

    # Client-only process: needs a Registry with the same Flow definitions.
    visit_flow = HomeVisitFlow()
    flow = AF(None, visit_flow)  # type: ignore[arg-type]  # Steps unused in a client
    registry = Registry([visit_flow, flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache-client", 1 << 26))
    client = AsyncClient(registry, cache, ClientOptions(server_address=SERVER_ADDRESS))
    c = AdoptionController(client, visit_flow, flow)
    cmd, *a = argv
    try:
        if cmd == "apply":
            print(await c.start_application(*a[:3]))
        elif cmd == "decide":
            print(await c.decide(a[0], a[1] == "approve", *a[2:4]))
        elif cmd == "withdraw":
            print(await c.withdraw(a[0], *a[1:2]))
        elif cmd == "state":
            print(asdict(await c.get_state(a[0])))
        elif cmd == "start-visit":
            print(await c.start_visit(a[0]))
        elif cmd == "visit":
            print(asdict(await c.get_visit(a[0])))
        elif cmd == "stop-visit":
            await c.stop_visit(a[0])
        else:
            print(__doc__)
    finally:
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(_main(sys.argv[1:]))
