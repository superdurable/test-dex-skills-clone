"""Minimal controller: runs the Worker and a JSON HTTP API (no UI).

  POST /transfers            {"product","source","destination","quantity","note"?,"transfer_id"?}
  GET  /transfers/<id>       -> {"transfer_id","status","stage","detail","flow_status"}

Env: DEX_ADDRESS (default 127.0.0.1:8801), PORT (default 8080), DEX_TEST_SERVICES_URL.
"""
import json
import os
import threading
import uuid
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from dex import (
    BlobCacheConfig, Client, ClientOptions, FlowStatus, Registry, StartFlowOptions,
    Worker, WorkerOptions, open_blob_cache,
)

from .flow import DETAIL, STAGE, STATUS, Transfer, TransferFlow

FLOW = TransferFlow()


class App:
    def __init__(self, address: str):
        self.cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
        self.registry = Registry([FLOW])
        self.worker = Worker(self.registry, self.cache, WorkerOptions(server_address=address))
        self.client = Client(self.registry, self.cache, ClientOptions(server_address=address))
        self.thread = threading.Thread(target=self.worker.start, daemon=True)

    def start(self):
        self.thread.start()
        self.worker.wait_pull_registered(timeout=30)

    def stop(self):
        self.worker.close()
        self.thread.join(timeout=30)
        self.client.close()
        self.cache.close()

    def request_transfer(self, body: dict) -> dict:
        tid = body.get("transfer_id") or f"transfer-{uuid.uuid4().hex}"
        t = Transfer(tid, str(body["product"]), str(body["source"]),
                     str(body["destination"]), int(body["quantity"]), str(body.get("note") or ""))
        # Request ID derived from the transfer ID: a repeated request never starts a second run.
        opts = (StartFlowOptions(request_id=f"start:{tid}", ignore_already_started=True)
                .with_attribute(STATUS, "in_progress")
                .with_attribute(STAGE, "requested"))
        self.client.start_flow(FLOW, tid, t, opts)
        return {"transfer_id": tid, "status": "in_progress"}

    def state(self, tid: str) -> dict | None:
        try:
            v = self.client.get_attributes(tid, STATUS, STAGE, DETAIL)
        except Exception:
            return None
        status = v.get(STATUS)
        if not status:
            return None
        return {"transfer_id": tid, "status": status, "stage": v.get(STAGE) or "",
                "detail": v.get(DETAIL) or ""}


def make_handler(app: App):
    class H(BaseHTTPRequestHandler):
        def _send(self, code, obj):
            data = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            if self.path != "/transfers":
                return self._send(404, {"error": "not found"})
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
                self._send(202, app.request_transfer(body))
            except (KeyError, ValueError, TypeError) as e:
                self._send(400, {"error": f"bad request: {e}"})
            except Exception as e:  # already started etc.
                self._send(409, {"error": str(e)})

        def do_GET(self):
            if self.path.startswith("/transfers/"):
                s = app.state(self.path.split("/", 2)[2])
                return self._send(200, s) if s else self._send(404, {"error": "unknown transfer"})
            self._send(404, {"error": "not found"})

        def log_message(self, *a):
            pass
    return H


def main():
    app = App(os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    app.start()
    srv = ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("PORT", "8080"))), make_handler(app))
    try:
        srv.serve_forever()
    finally:
        srv.server_close()
        app.stop()


if __name__ == "__main__":
    main()
