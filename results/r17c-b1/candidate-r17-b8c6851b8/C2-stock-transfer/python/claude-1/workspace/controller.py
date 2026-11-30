"""Minimal controller.  Usage:
  controller.py [--dex-address HOST:PORT] worker
  controller.py start TRANSFER_ID PRODUCT SOURCE DEST QTY [NOTE]
  controller.py status TRANSFER_ID
  controller.py wait TRANSFER_ID [SECONDS]
"""
import argparse
import json
import os
import sys
import tempfile
from datetime import timedelta

from dex import (
    Client, ClientOptions, FlowAlreadyStartedError, Registry, StartFlowOptions, Worker,
    WorkerOptions, open_blob_cache, BlobCacheConfig,
)

from transfers.flow import (
    DETAIL, IN_PROGRESS, STAGE, STATUS, TRANSFER_FLOW, TransferRequest,
)


def flow_id(tid: str) -> str:
    return f"transfer-{tid}"


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--dex-address", default=os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    p.add_argument("--cache-dir", default=os.path.join(tempfile.gettempdir(), "transfer-blob-cache"))
    p.add_argument("cmd", choices=["worker", "start", "status", "wait"])
    p.add_argument("args", nargs="*")
    a = p.parse_args()

    cache = open_blob_cache(BlobCacheConfig(a.cache_dir, 1 << 28))
    registry = Registry([TRANSFER_FLOW])

    if a.cmd == "worker":
        import threading
        worker = Worker(registry, cache, WorkerOptions(server_address=a.dex_address))
        t = threading.Thread(target=worker.start, daemon=True)
        t.start()
        worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        try:
            t.join()
        except KeyboardInterrupt:
            worker.close()
            t.join()
        return 0

    client = Client(registry, cache, ClientOptions(server_address=a.dex_address))
    try:
        if a.cmd == "start":
            tid, product, src, dst, qty = a.args[:5]
            note = a.args[5] if len(a.args) > 5 else ""
            req = TransferRequest(tid, product, src, dst, int(qty), note)
            opts = (StartFlowOptions(request_id=f"start-{tid}", ignore_already_started=True)
                    .with_attribute(STATUS, IN_PROGRESS))
            run = client.start_flow(TRANSFER_FLOW, flow_id(tid), req, opts)
            print(json.dumps({"transfer_id": tid, "run_id": run}))
        elif a.cmd in ("status", "wait"):
            tid = a.args[0]
            if a.cmd == "wait":
                try:
                    client.wait_for_flow(flow_id(tid), timedelta(seconds=float(a.args[1]) if len(a.args) > 1 else 60))
                except Exception as e:  # long poll expiry: still running
                    print(f"# {type(e).__name__}", file=sys.stderr)
            v = client.get_attributes(flow_id(tid), STATUS, DETAIL, STAGE)
            print(json.dumps({"transfer_id": tid, "status": v.get(STATUS), "detail": v.get(DETAIL),
                              "stage": v.get(STAGE)}))
    finally:
        client.close()
        cache.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
