"""Minimal controller.

  python controller.py worker                                  # run the Worker
  python controller.py start APP_NO TRAVELER [DOC ...]         # start an application
  python controller.py choose-slot APP_NO SLOT                 # traveler picks pickup slot
  python controller.py status APP_NO                           # read current state
  python controller.py watch APP_NO [SECONDS]                  # print status, then each change
  python controller.py result APP_NO [SECONDS]                 # wait for the process to finish

Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL.
"""
import asyncio
import sys
from datetime import timedelta

from dex import (
    AsyncClient, AttributeMatch, FlowAlreadyStartedError, FlowClosingError,
    FlowNotActiveOrNotFoundError, FlowTimeoutPolicy, RequestTimeoutError, StartFlowOptions,
    WaitForAttributeOptions,
)

from visa import app as visa_app
from visa import flow as vf


def flow_id(application_number: str) -> str:
    return f"visa-application-{application_number}"


async def start_application(client: AsyncClient, application_number: str, traveler: str,
                            documents: list[str] | None = None) -> str:
    """Start the process; repeating the call for the same application is a no-op."""
    fid = flow_id(application_number)
    application = vf.VisaApplication(application_number, traveler, documents or [])
    options = (
        StartFlowOptions(
            timeout=vf.LEGAL_DEADLINE,
            timeout_policy=FlowTimeoutPolicy.HANDLER,
            request_id=fid,
            ignore_already_started=True,
        )
        .with_attribute(vf.APPLICATION, application)
        .with_attribute(vf.STATE, vf.SUBMITTING)
    )
    try:
        await client.start_flow(visa_app.VISA_FLOW, fid, application, options)
    except FlowAlreadyStartedError:
        pass
    return fid


async def choose_pickup_slot(client: AsyncClient, application_number: str, slot: str) -> str:
    try:
        return await client.invoke_rpc(visa_app.VISA_FLOW.choose_pickup_slot, flow_id(application_number), slot)
    except (FlowNotActiveOrNotFoundError, FlowClosingError):
        return "rejected: application is closed"


async def get_status(client: AsyncClient, application_number: str) -> dict:
    v = await client.get_attributes(
        flow_id(application_number), vf.STATE, vf.CHECK_STATUS, vf.CASE_NUMBER, vf.PICKUP_SLOT, vf.REVISION)
    return {
        "application_number": application_number,
        "state": v.get(vf.STATE, ""),
        "check_status": v.get(vf.CHECK_STATUS, ""),
        "case_number": v.get(vf.CASE_NUMBER, ""),
        "pickup_slot": v.get(vf.PICKUP_SLOT, ""),
        "revision": v.get(vf.REVISION, 0),
    }


async def wait_for_change(client: AsyncClient, application_number: str, after_revision: int,
                          timeout: float = 60) -> dict:
    """Return the status once it changed after `after_revision` (or the current one on timeout/close)."""
    try:
        await client.wait_for_attribute_match(
            flow_id(application_number), vf.REVISION, AttributeMatch.greater_than(after_revision),
            WaitForAttributeOptions(request_timeout=timedelta(seconds=max(1, int(timeout)))))
    except (RequestTimeoutError, FlowNotActiveOrNotFoundError, FlowClosingError):
        pass
    return await get_status(client, application_number)


async def watch(client: AsyncClient, application_number: str, seconds: float) -> None:
    loop = asyncio.get_running_loop()
    end = loop.time() + seconds
    st = await get_status(client, application_number)
    print(st, flush=True)
    while loop.time() < end and st["state"] not in (
            vf.PICKUP_SCHEDULED, vf.REFUSED, vf.SUBMISSION_FAILED, vf.CHECK_OVERDUE, vf.EXPIRED):
        new = await wait_for_change(client, application_number, st["revision"], min(30, end - loop.time()))
        if new["revision"] != st["revision"]:
            print(new, flush=True)
        st = new


async def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__)
        return 2
    cmd, args = argv[0], argv[1:]
    if cmd == "worker":
        await visa_app.run_worker()
        return 0
    cache = visa_app.open_cache()
    client = visa_app.make_client(cache)
    try:
        if cmd == "start":
            print(await start_application(client, args[0], args[1], args[2:]))
        elif cmd == "choose-slot":
            print(await choose_pickup_slot(client, args[0], args[1]))
        elif cmd == "status":
            print(await get_status(client, args[0]))
        elif cmd == "watch":
            await watch(client, args[0], float(args[1]) if len(args) > 1 else 300)
        elif cmd == "result":
            r = await client.wait_for_flow(flow_id(args[0]), timedelta(seconds=float(args[1]) if len(args) > 1 else 60))
            print(r.status, r.single_output(str) if r.status.name == "COMPLETED" else "")
        else:
            print(__doc__)
            return 2
    finally:
        await client.close()
        cache.close()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1:])))
