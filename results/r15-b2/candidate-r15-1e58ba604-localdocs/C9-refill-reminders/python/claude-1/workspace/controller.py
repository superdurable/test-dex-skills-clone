"""Minimal controller.

  python controller.py worker                 # run the Worker only
  python controller.py serve [--port 8080]    # Worker + HTTP API
  python controller.py start ID PHONE "2026-12-01 09:00 Europe/Berlin" [MESSAGE]
  python controller.py refill ID | stop ID | state ID

HTTP: POST /prescriptions, POST /prescriptions/{id}/refill, POST /prescriptions/{id}/stop,
      GET /prescriptions/{id}
"""
import hashlib
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from dex import (FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
                 FlowNotFoundError, RpcLockConflictError, StartFlowOptions)

import app
from refill_reminder_flow import (ENDED_AT, ENDED_BY, END_REQUEST, FIRST_DUE_AT, LAST_SENT_AT,
                                  NEXT_REMINDER_AT, RAW_FIRST_TIME, SENT_COUNT, STATUS,
                                  TIME_UNREADABLE, PrescriptionReminder)


def start(client, pid: str, phone: str, first_at: str, message: str = "") -> dict:
    req = PrescriptionReminder(pid, phone, first_at, message)
    # Request ID derived from the whole logical request: repeating the same start is a no-op.
    rid = hashlib.sha256(json.dumps([pid, phone, first_at, message]).encode()).hexdigest()
    try:
        client.start_flow(app.FLOW, pid, req, StartFlowOptions(request_id=f"start-{rid}", ignore_already_started=True))
    except FlowAlreadyStartedError:
        return {"error": "prescription already has a reminder run with different details", "http": 409}
    return state(client, pid)


def end(client, pid: str, reason: str) -> dict:
    for attempt in range(6):
        try:
            client.invoke_rpc(app.FLOW.end_reminders, pid, reason)
            break
        except RpcLockConflictError:
            time.sleep(0.2 * (attempt + 1))
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            break  # already ended; the state shows which event ended it
    return state(client, pid)


def state(client, pid: str) -> dict:
    try:
        v = client.get_attributes(pid, STATUS, SENT_COUNT, TIME_UNREADABLE, RAW_FIRST_TIME, FIRST_DUE_AT,
                                  NEXT_REMINDER_AT, LAST_SENT_AT, END_REQUEST, ENDED_BY, ENDED_AT)
        info = client.describe_flow(pid)
    except FlowNotFoundError:
        return {"error": "unknown prescription", "http": 404}
    return {
        "prescription_id": pid,
        "status": v.get(STATUS, "starting") or "starting",
        "run_status": str(info.status),
        "reminders_sent": v.get(SENT_COUNT, 0),
        "first_time_unreadable": bool(v.get(TIME_UNREADABLE, False)),
        "entered_first_time": v.get(RAW_FIRST_TIME, ""),
        "first_reminder_due_at": v.get(FIRST_DUE_AT, ""),
        "next_reminder_at": v.get(NEXT_REMINDER_AT, ""),
        "last_sent_at": v.get(LAST_SENT_AT, ""),
        "end_requested_by": v.get(END_REQUEST, ""),  # "refilled" or "stop_reply"
        "ended_by": v.get(ENDED_BY, ""),
        "ended_at": v.get(ENDED_AT, ""),
    }


def make_handler(client):
    class H(BaseHTTPRequestHandler):
        def _send(self, body: dict):
            code = body.pop("http", 200)
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _route(self, method):
            parts = [p for p in self.path.split("?")[0].split("/") if p]
            try:
                if parts[:1] != ["prescriptions"]:
                    return self._send({"error": "not found", "http": 404})
                if method == "POST" and len(parts) == 1:
                    n = int(self.headers.get("Content-Length") or 0)
                    b = json.loads(self.rfile.read(n) or b"{}")
                    return self._send(start(client, b["prescription_id"], b["phone_number"],
                                            b.get("first_reminder_at") or "", b.get("message", "")))
                if method == "GET" and len(parts) == 2:
                    return self._send(state(client, parts[1]))
                if method == "POST" and len(parts) == 3 and parts[2] in ("refill", "stop"):
                    return self._send(end(client, parts[1], "refilled" if parts[2] == "refill" else "stop_reply"))
                self._send({"error": "not found", "http": 404})
            except (KeyError, ValueError) as e:
                self._send({"error": f"bad request: {e}", "http": 400})

        def do_GET(self): self._route("GET")
        def do_POST(self): self._route("POST")
        def log_message(self, *a): pass
    return H


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "serve"
    cache = app.open_cache()
    try:
        if cmd in ("worker", "serve"):
            worker, _ = app.start_worker(cache)
            client = app.make_client(cache)
            print("worker ready", flush=True)
            try:
                if cmd == "serve":
                    port = int(argv[argv.index("--port") + 1]) if "--port" in argv else 8080
                    srv = ThreadingHTTPServer(("127.0.0.1", port), make_handler(client))
                    print(f"listening on {port}", flush=True)
                    srv.serve_forever()
                else:
                    while True:
                        time.sleep(3600)
            except KeyboardInterrupt:
                pass
            finally:
                worker.close()
        else:
            client = app.make_client(cache)
            if cmd == "start":
                out = start(client, argv[2], argv[3], argv[4], argv[5] if len(argv) > 5 else "")
            elif cmd == "refill":
                out = end(client, argv[2], "refilled")
            elif cmd == "stop":
                out = end(client, argv[2], "stop_reply")
            elif cmd == "state":
                out = state(client, argv[2])
            else:
                sys.exit(__doc__)
            out.pop("http", None)
            print(json.dumps(out, indent=2))
    finally:
        pass


if __name__ == "__main__":
    main(sys.argv)
