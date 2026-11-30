#!/usr/bin/env python
"""Minimal controller for the stock-transfer process.

  controller.py worker                       run the Dex Worker (blocks)
  controller.py start --source A --destination B --product P --quantity N [--note T] [--transfer-id ID]
  controller.py status TRANSFER_ID           in_progress | completed | refused | failed
  controller.py wait TRANSFER_ID [--timeout S]

Env: DEX_SERVER_ADDRESS (default localhost:8801), DEX_TEST_SERVICES_URL (warehouse system).
"""
import argparse
import json
import signal
import sys
import threading
import uuid
from datetime import timedelta

from dex import FlowAlreadyStartedError, FlowNotFoundError, LongPollTimeoutError, StartFlowOptions

from transfers.app import FLOW, WorkerRunner, make_client
from transfers.flow import DETAIL, IN_PROGRESS, STAGE, STATUS, TransferRequest


def flow_id(transfer_id: str) -> str:
    return f"transfer-{transfer_id}"


def start_transfer(client, source, destination, product, quantity, note="", transfer_id=None) -> str:
    """Start a transfer; returns its id. Repeating a call with the same id is harmless."""
    transfer_id = transfer_id or uuid.uuid4().hex
    req = TransferRequest(transfer_id, source, destination, product, int(quantity), note or "")
    opts = (StartFlowOptions(request_id=f"start-{transfer_id}", ignore_already_started=True)
            .with_attribute(STATUS, IN_PROGRESS)
            .with_attribute(STAGE, "queued"))
    client.start_flow(FLOW, flow_id(transfer_id), req, opts)
    return transfer_id


def get_state(client, transfer_id: str) -> dict:
    try:
        values = client.get_attributes(flow_id(transfer_id), STATUS, STAGE, DETAIL)
    except FlowNotFoundError:
        return {"transfer_id": transfer_id, "status": "unknown"}
    return {"transfer_id": transfer_id, "status": values.get(STATUS, IN_PROGRESS),
            "stage": values.get(STAGE, ""), "detail": values.get(DETAIL, "")}


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start")
    for a in ("source", "destination", "product"):
        s.add_argument(f"--{a}", required=True)
    s.add_argument("--quantity", type=int, required=True)
    s.add_argument("--note", default="")
    s.add_argument("--transfer-id")
    st = sub.add_parser("status"); st.add_argument("transfer_id")
    w = sub.add_parser("wait"); w.add_argument("transfer_id"); w.add_argument("--timeout", type=float, default=300)
    a = p.parse_args(argv)

    if a.cmd == "worker":
        stop = threading.Event()
        signal.signal(signal.SIGTERM, lambda *_: stop.set())
        signal.signal(signal.SIGINT, lambda *_: stop.set())
        with WorkerRunner():
            print("worker ready", flush=True)
            stop.wait()
        return 0

    client, cache = make_client()
    try:
        if a.cmd == "start":
            tid = start_transfer(client, a.source, a.destination, a.product, a.quantity, a.note, a.transfer_id)
            print(json.dumps(get_state(client, tid)))
        elif a.cmd == "status":
            print(json.dumps(get_state(client, a.transfer_id)))
        elif a.cmd == "wait":
            try:
                client.wait_for_flow(flow_id(a.transfer_id), timedelta(seconds=a.timeout))
            except LongPollTimeoutError:
                pass
            print(json.dumps(get_state(client, a.transfer_id)))
    finally:
        client.close()
        cache.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
