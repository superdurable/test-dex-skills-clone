"""Worker + minimal HTTP controller.

POST /digitizations            {"collection_id": "C-1", "box_count": 40}   start
POST /digitizations/<id>/stop                                              stop (both kinds)
GET  /digitizations/<id>                                                   state
"""
from __future__ import annotations

import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from dex import (
    BlobCacheConfig, Client, ClientOptions, DexServiceError, FlowClosingError,
    FlowNotActiveOrNotFoundError, Registry, StartFlowOptions, Worker, WorkerOptions,
    open_blob_cache,
)

from .flow import (
    CC_DONE, CC_STATE, OCR_DONE, OCR_STATE, STOP_REQUESTED, Digitization, DigitizationFlow,
)

FLOW = DigitizationFlow()


def flow_id(collection_id: str) -> str:
    return f"digitization-{collection_id}"


class Controller:
    def __init__(self, server_address: str) -> None:
        self.cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
        self.registry = Registry([FLOW])
        self.worker = Worker(self.registry, self.cache, WorkerOptions(server_address=server_address))
        self.client = Client(self.registry, self.cache, ClientOptions(server_address=server_address))
        self.thread = threading.Thread(target=self.worker.start, daemon=True)

    def open(self) -> None:
        self.thread.start()
        self.worker.wait_pull_registered(timeout=30)

    def close(self) -> None:
        self.worker.close()
        self.thread.join(timeout=60)
        self.client.close()
        self.cache.close()

    def start(self, collection_id: str, box_count: int) -> dict:
        fid = flow_id(collection_id)
        # Request ID is the Flow ID: a repeated start returns the same run instead of a second one.
        self.client.start_flow(FLOW, fid, Digitization(collection_id, box_count),
                               StartFlowOptions(request_id=fid, ignore_already_started=True))
        return self.state(collection_id)

    def stop(self, collection_id: str) -> dict:
        try:
            self.client.invoke_rpc(FLOW.stop_digitization, flow_id(collection_id))
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            pass  # already ended
        return self.state(collection_id)

    def state(self, collection_id: str) -> dict:
        fid = flow_id(collection_id)
        v = self.client.get_attributes(fid, OCR_DONE, OCR_STATE, CC_DONE, CC_STATE, STOP_REQUESTED)
        info = self.client.describe_flow(fid)

        def kind(done, st):
            state = v.get(st, "running")
            return {"boxes_done": v.get(done, 0), "state": state,
                    "stopped_early": state == "stopped"}
        return {"collection_id": collection_id, "flow_status": str(info.status) if hasattr(info, "status") else str(info),
                "stop_requested": bool(v.get(STOP_REQUESTED, False)),
                "ocr": kind(OCR_DONE, OCR_STATE), "color_correction": kind(CC_DONE, CC_STATE)}


def make_handler(c: Controller):
    class H(BaseHTTPRequestHandler):
        def _send(self, code, body):
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _run(self, fn):
            try:
                self._send(200, fn())
            except DexServiceError as e:
                self._send(404 if "not found" in str(e).lower() else 502, {"error": str(e)})
            except Exception as e:  # noqa: BLE001
                self._send(400, {"error": str(e)})

        def do_POST(self):
            parts = self.path.strip("/").split("/")
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n) or b"{}")
            if parts == ["digitizations"]:
                self._run(lambda: c.start(str(body["collection_id"]), int(body["box_count"])))
            elif len(parts) == 3 and parts[0] == "digitizations" and parts[2] == "stop":
                self._run(lambda: c.stop(parts[1]))
            else:
                self._send(404, {"error": "unknown"})

        def do_GET(self):
            parts = self.path.strip("/").split("/")
            if len(parts) == 2 and parts[0] == "digitizations":
                self._run(lambda: c.state(parts[1]))
            else:
                self._send(404, {"error": "unknown"})

        def log_message(self, *a):
            pass
    return H


def main() -> None:
    c = Controller(os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    c.open()
    srv = ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("CONTROLLER_PORT", "8080"))), make_handler(c))
    try:
        srv.serve_forever()
    finally:
        c.close()


if __name__ == "__main__":
    main()
