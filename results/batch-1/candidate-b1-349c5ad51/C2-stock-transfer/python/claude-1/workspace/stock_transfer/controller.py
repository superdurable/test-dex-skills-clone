"""Minimal controller: starts the process, triggers every user action, reads state.

User actions: request a transfer (with an optional note). Reading the state is
how staff see in-progress / completed / refused / failed at any time.

    python -m stock_transfer.controller worker --server 127.0.0.1:PORT
    python -m stock_transfer.controller start  --server ... --id T-1 --product P --quantity 5 \
        --source WH-A --destination WH-B [--note "..."]
    python -m stock_transfer.controller status --server ... --id T-1
    python -m stock_transfer.controller wait   --server ... --id T-1 [--seconds 30]

`PORT` is the Server address that `dexcli dev` prints.
"""

from __future__ import annotations

import argparse
import json
import threading
from dataclasses import asdict
from datetime import timedelta

from dex import (
    Client,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowNotFoundError,
    IdReusePolicy,
    Registry,
    StartFlowOptions,
    Worker,
    WorkerOptions,
    open_blob_cache,
    BlobCacheConfig,
)

from . import transfer_flow as tf
from .transfer_flow import Transfer
from .warehouse_system import FakeWarehouseSystem

# One composition point: the same Flow instance goes to Registry and Client calls.
WAREHOUSE = FakeWarehouseSystem()  # replace with the real warehouse client
FLOW = tf.StockTransferFlow(WAREHOUSE)


def _open(server: str):
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    registry = Registry([FLOW])
    return cache, registry


def run_worker(server: str) -> None:
    cache, registry = _open(server)
    worker = Worker(registry, cache, WorkerOptions(server_address=server))
    thread = threading.Thread(target=worker.start, daemon=True)
    thread.start()
    worker.wait_pull_registered(timeout=30)
    print("worker ready", flush=True)
    try:
        thread.join()
    except KeyboardInterrupt:
        pass
    finally:
        worker.close()
        thread.join(timeout=30)
        cache.close()


def start_transfer(client: Client, transfer: Transfer) -> str:
    """Start (or re-attach to) the transfer. The transfer ID is the Flow ID, and a
    retried call with the same ID returns the same run. The caller supplies facts
    only; the Flow decides refusal and status."""
    options = StartFlowOptions(
        request_id=f"start-{transfer.transfer_id}",
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.DISALLOW,
    )
    return client.start_flow(FLOW, transfer.transfer_id, transfer, options)


def get_transfer_state(client: Client, transfer_id: str) -> dict:
    """What staff see: IN_PROGRESS, COMPLETED, REFUSED or FAILED, plus detail."""
    try:
        v = client.get_attributes(
            transfer_id, tf.TRANSFER, tf.STATUS, tf.STAGE, tf.REASON, tf.REVERSAL
        )
    except FlowNotFoundError:
        return {"transfer_id": transfer_id, "status": "NOT_FOUND"}
    transfer = v.get(tf.TRANSFER)
    return {
        "transfer_id": transfer_id,
        # Unset only in the instant before the first Step commits: the run exists, so in progress.
        "status": v.get(tf.STATUS) or tf.IN_PROGRESS,
        "last_completed_stage": v.get(tf.STAGE) or None,
        "reason": v.get(tf.REASON) or None,
        "reversal": v.get(tf.REVERSAL) or None,
        "transfer": asdict(transfer) if transfer else None,
    }


def wait_for_transfer(client: Client, transfer_id: str, seconds: float) -> dict:
    """Wait (bounded) for the run to close, then read the state."""
    try:
        client.wait_for_flow(transfer_id, timedelta(seconds=seconds))
    except DexServiceError:
        pass  # long-poll expiry or a failed run: the state read below says which
    except TimeoutError:
        pass
    return get_transfer_state(client, transfer_id)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    p.add_argument("command", choices=["worker", "start", "status", "wait"])
    p.add_argument("--server", required=True)
    p.add_argument("--id")
    p.add_argument("--product")
    p.add_argument("--quantity", type=int)
    p.add_argument("--source")
    p.add_argument("--destination")
    p.add_argument("--note", default="")
    p.add_argument("--seconds", type=float, default=30)
    a = p.parse_args()

    if a.command == "worker":
        run_worker(a.server)
        return
    cache, registry = _open(a.server)
    client = Client(registry, cache, ClientOptions(server_address=a.server))
    try:
        if a.command == "start":
            t = Transfer(a.id, a.product, a.quantity, a.source, a.destination, a.note)
            try:
                print("run id:", start_transfer(client, t))
            except FlowAlreadyStartedError:
                print(f"transfer id {a.id} is already used by a different request")
        elif a.command == "status":
            print(json.dumps(get_transfer_state(client, a.id), indent=2))
        else:
            print(json.dumps(wait_for_transfer(client, a.id, a.seconds), indent=2))
    finally:
        client.close()
        cache.close()


if __name__ == "__main__":
    main()
