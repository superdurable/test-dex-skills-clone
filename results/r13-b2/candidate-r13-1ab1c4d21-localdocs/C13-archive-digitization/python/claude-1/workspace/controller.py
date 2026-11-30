"""Controller: runs the Worker, starts a digitization, stops it, reads its state.

  python controller.py [--address HOST:PORT] worker
  python controller.py start COLLECTION_ID BOX_COUNT
  python controller.py stop COLLECTION_ID
  python controller.py status COLLECTION_ID
"""
import argparse
import json
import os
import sys
import threading

from dex import (
    BlobCacheConfig, Client, ClientOptions, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, PullWorkerOptions, Registry, StartFlowOptions, Worker, WorkerOptions,
    open_blob_cache,
)

from digitization.flow import (
    CC_DONE, CC_FAILURE, CC_STATE, MAX_BOXES, OCR_DONE, OCR_FAILURE, OCR_STATE,
    STOP_REQUESTED, TOTAL_BOXES, DigitizationFlow, DigitizationRequest,
)

FLOW = DigitizationFlow()  # one instance, shared by Registry and Client calls


def flow_id(collection_id: str) -> str:
    return f"digitization-{collection_id}"


def build(address: str, cache_dir: str):
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([FLOW])
    return cache, registry


def run_worker(address: str, cache_dir: str) -> None:
    cache, registry = build(address, cache_dir)
    worker = Worker(registry, cache, WorkerOptions(
        server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=32)))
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


def with_client(address: str, cache_dir: str, fn):
    cache, registry = build(address, cache_dir)
    client = Client(registry, cache, ClientOptions(server_address=address))
    try:
        return fn(client)
    finally:
        client.close()
        cache.close()


def start(client: Client, collection_id: str, box_count: int) -> dict:
    if not 1 <= box_count <= MAX_BOXES:
        raise SystemExit(f"box_count must be between 1 and {MAX_BOXES}")
    fid = flow_id(collection_id)
    # A stable request ID makes a repeated start return the same run.
    opts = StartFlowOptions(request_id=fid, ignore_already_started=True)
    run_id = client.start_flow(FLOW, fid, DigitizationRequest(collection_id, box_count), opts)
    return {"flow_id": fid, "run_id": run_id}


def stop(client: Client, collection_id: str) -> dict:
    try:
        return {"result": client.invoke_rpc(FLOW.stop_digitization, flow_id(collection_id))}
    except (FlowNotActiveOrNotFoundError, FlowClosingError):
        return {"result": "already finished"}


def status(client: Client, collection_id: str) -> dict:
    fid = flow_id(collection_id)
    try:
        info = client.describe_flow(fid)
    except FlowNotFoundError:
        return {"error": "unknown collection"}
    v = client.get_attributes(
        fid, TOTAL_BOXES, STOP_REQUESTED, OCR_DONE, CC_DONE, OCR_STATE, CC_STATE,
        OCR_FAILURE, CC_FAILURE)

    def lane(done, state, failure):
        s = v.get(state, "running")
        out = {"boxes_done": v.get(done, 0), "state": s,
               "stopped_early": s in ("stopped", "failed")}
        if v.get(failure):
            out["failure"] = v.get(failure)
        return out

    return {
        "collection_id": collection_id,
        "flow_status": info.status.name,
        "total_boxes": v.get(TOTAL_BOXES, 0),
        "stop_requested": v.get(STOP_REQUESTED, False),
        "ocr": lane(OCR_DONE, OCR_STATE, OCR_FAILURE),
        "color_correction": lane(CC_DONE, CC_STATE, CC_FAILURE),
    }


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--address", default=os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    p.add_argument("--cache-dir", default=".dex-blob-cache")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start"); s.add_argument("collection_id"); s.add_argument("box_count", type=int)
    sub.add_parser("stop").add_argument("collection_id")
    sub.add_parser("status").add_argument("collection_id")
    a = p.parse_args()
    if a.cmd == "worker":
        run_worker(a.address, a.cache_dir)
        return
    fn = {
        "start": lambda c: start(c, a.collection_id, a.box_count),
        "stop": lambda c: stop(c, a.collection_id),
        "status": lambda c: status(c, a.collection_id),
    }[a.cmd]
    print(json.dumps(with_client(a.address, a.cache_dir + "-cli", fn), indent=2))


if __name__ == "__main__":
    main()
