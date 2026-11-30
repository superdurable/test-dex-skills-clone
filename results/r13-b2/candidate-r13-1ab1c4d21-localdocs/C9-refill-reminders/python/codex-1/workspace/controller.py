"""Run the Dex worker or operate a fill from the command line."""

import argparse
from dataclasses import asdict
from hashlib import sha256
import json
import os
from pathlib import Path
import signal
from threading import Thread
import time

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    DexServiceError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    IdReusePolicy,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    Worker,
    WorkerOptions,
    open_blob_cache,
)

from reminder_flow import (
    DELIVERY_UNCERTAIN,
    FIRST_TIME_UNREADABLE,
    NEXT_ATTEMPT_AT,
    REMINDERS_SENT,
    STOP_REASON,
    PrescriptionFill,
    PrescriptionReminderFlow,
    SmsGateway,
    StopReason,
)


def start_fill(
    client: Client, flow: PrescriptionReminderFlow, flow_id: str, fill: PrescriptionFill
) -> str:
    payload = json.dumps(asdict(fill), sort_keys=True).encode("utf-8")
    return client.start_flow(
        flow,
        flow_id,
        fill,
        StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True,
            request_id="fill-" + sha256(payload).hexdigest(),
        ),
    )


def read_status(client: Client, flow_id: str) -> dict:
    attributes = client.get_attributes(
        flow_id, FIRST_TIME_UNREADABLE, NEXT_ATTEMPT_AT, REMINDERS_SENT,
        DELIVERY_UNCERTAIN, STOP_REASON,
    )
    unreadable = attributes.get(FIRST_TIME_UNREADABLE)
    reason = attributes.get(STOP_REASON)
    next_at = None if reason else attributes.get(NEXT_ATTEMPT_AT)
    status = "stopped" if reason else "scheduled" if next_at else "initializing"
    return {
        "flow_id": flow_id,
        "status": status,
        "first_time_unreadable": unreadable,
        "reminders_sent": attributes.get(REMINDERS_SENT, 0),
        "delivery_uncertain": attributes.get(DELIVERY_UNCERTAIN, False),
        "stop_reason": reason,
        "next_attempt_at": next_at.isoformat() if next_at else None,
    }


def stop_fill(
    client: Client, flow: PrescriptionReminderFlow, flow_id: str, reason: StopReason
) -> dict:
    options = RPCInvokeOptions(request_id=f"end-reminders-{reason.value}")
    lock_deadline = time.monotonic() + 75
    backoff = 0.05
    while True:
        try:
            client.invoke_rpc(flow.end_reminders, flow_id, reason, options=options)
            break
        except RpcLockConflictError:
            if time.monotonic() >= lock_deadline:
                raise
            time.sleep(backoff)
            backoff = min(backoff * 2, 0.5)
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            status = read_status(client, flow_id)
            if status["stop_reason"]:
                return status
            raise

    return read_status(client, flow_id)


def run_worker(registry: Registry, cache, address: str) -> None:
    worker = Worker(registry, cache, WorkerOptions(server_address=address))
    errors: list[Exception] = []

    def work() -> None:
        try:
            worker.start()
        except Exception as error:
            errors.append(error)

    def shutdown(signum, frame) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, shutdown)
    thread = Thread(target=work, name="dex-worker")
    thread.start()
    try:
        worker.wait_pull_registered(timeout=15)
        print(f"Worker ready on {address} (PID {os.getpid()})", flush=True)
        thread.join()
    except KeyboardInterrupt:
        pass
    finally:
        worker.close()
        thread.join()
    if errors:
        raise errors[0]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--address", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="process timers, sends, and refill or STOP actions")

    start = commands.add_parser("start", help="start reminders after a fill")
    start.add_argument("fill_id")
    start.add_argument("phone_number")
    start.add_argument("first_reminder", help='local time and IANA zone, e.g. "2026-12-01 09:00 Europe/Berlin"')

    for name, help_text in (
        ("refill", "end reminders because the prescription was refilled"),
        ("stop", "end reminders because the patient replied STOP"),
        ("status", "read the committed reminder state"),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("fill_id")

    args = parser.parse_args()
    gateway_url = os.getenv("DEX_TEST_SERVICES_URL", "").strip()
    if args.command == "worker" and not gateway_url:
        parser.error("set DEX_TEST_SERVICES_URL to the provided SMS gateway base URL")

    flow = PrescriptionReminderFlow(SmsGateway(gateway_url))
    registry = Registry([flow])
    cache_path = Path(__file__).resolve().parent / ".dex-local" / f"cache-{args.command}"
    cache_path.mkdir(parents=True, exist_ok=True)
    cache = open_blob_cache(BlobCacheConfig(str(cache_path), 64 << 20))
    try:
        if args.command == "worker":
            run_worker(registry, cache, args.address)
            return

        if not args.fill_id.strip():
            parser.error("fill_id must be nonempty")
        flow_id = f"refill-reminder-{args.fill_id}"
        client = Client(registry, cache, ClientOptions(server_address=args.address))
        try:
            if args.command == "start":
                phone_number = args.phone_number.strip()
                if not phone_number:
                    parser.error("phone_number must be nonempty")
                fill = PrescriptionFill(phone_number, args.first_reminder)
                output = {"flow_id": flow_id, "run_id": start_fill(client, flow, flow_id, fill)}
            elif args.command == "status":
                output = read_status(client, flow_id)
            else:
                reason = StopReason.REFILLED if args.command == "refill" else StopReason.SMS_STOP
                output = stop_fill(client, flow, flow_id, reason)
        finally:
            client.close()
        print(json.dumps(output))
    except DexServiceError as error:
        parser.exit(1, f"{error}\n")
    finally:
        cache.close()


if __name__ == "__main__":
    main()
