#!/usr/bin/env python3
"""Self-test of server.py: latency, idempotency, faults, records, client aborts, chat, and the log.

Usage: harness/mock-services/test-server.py
"""

import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
SPEC = {
    "services": [{
        "name": "shop", "description": "A test service.",
        "endpoints": [
            {"name": "pay", "kind": "effect", "method": "POST", "path": "/pay", "description": "Pays.",
             "latency": "100ms", "required": ["reference", "order"], "reference_field": "reference",
             "key_fields": ["order"], "response": {"payment": "P-{seq:04}", "order": "{request.order}"},
             "failure_modes": ["unavailable", "timeout_after_apply", "declined"],
             "outcomes": {"declined": {"status": 422, "body": {"error": "declined"}, "apply": False}}},
            {"name": "slow", "kind": "query", "method": "GET", "path": "/slow", "description": "Slow read.",
             "latency": "10s", "response": {"ok": True}},
            {"name": "submit", "kind": "effect", "method": "POST", "path": "/cases", "description": "Submits.",
             "required": ["reference"], "reference_field": "reference", "record_id_field": "case_number",
             "response": {"case_number": "C-{seq}"}},
            {"name": "status", "kind": "record_status", "method": "GET", "path": "/cases/{case_number}",
             "description": "Status.", "record": "shop.submit", "record_param": "case_number",
             "timeline": [{"after": "0s", "status": "received"}, {"after": "2s", "status": "in_review"},
                          {"after": "4s", "status_choices": [{"status": "approved", "weight": 1.0}]}],
             "response": {"case_number": "{record.case_number}", "status": "{record.status}"}},
            {"name": "withdraw", "kind": "record_update", "method": "POST", "path": "/cases/{case_number}/withdraw",
             "description": "Withdraws.", "record": "shop.submit", "record_param": "case_number",
             "set": {"status": "withdrawn"}},
            {"name": "start_job", "kind": "effect", "method": "POST", "path": "/jobs", "description": "Starts.",
             "required": ["reference", "job"], "reference_field": "reference", "record_id_field": "job",
             "key_fields": ["job"], "one_active_record": {"field": "status", "ended": ["done", "failed", "stopped"]},
             "response": {"job": "{request.job}", "status": "running"},
             "failure_modes": ["job_fails"],
             "outcomes": {"job_fails": {"record_final": {"status": "failed"}, "apply": True}}},
            {"name": "job_status", "kind": "record_status", "method": "GET", "path": "/jobs/{job}",
             "description": "Status.", "record": "shop.start_job", "record_param": "job",
             "timeline": [{"after": "0s", "status": "running"},
                          {"after": "3s", "status_choices": [{"status": "done", "weight": 1.0,
                                                              "fields": {"count": 120}}]}],
             "response": {"status": "{record.status}", "count": "{record.count}"}},
            {"name": "stop_job", "kind": "record_update", "method": "POST", "path": "/jobs/{job}/stop",
             "description": "Stops.", "record": "shop.start_job", "record_param": "job",
             "set": {"status": "stopped"}, "only_if": {"field": "status", "in": ["running"]}, "if_missing": "pending",
             "response": {"status": "{record.status}"}},
            {"name": "undo", "kind": "effect", "method": "POST", "path": "/undo", "description": "Undoes a payment.",
             "required": ["reference", "original"], "reference_field": "reference", "key_fields": ["original"],
             "requires_applied": {"field": "original", "endpoints": ["shop.pay"]}, "response": {"undone": True}},
            {"name": "export", "kind": "paged", "method": "GET", "path": "/export/{branch}", "description": "Pages.",
             "total_items": 5, "page_size": 2, "items_field": "records",
             "list_key": "{path.branch}", "list_stride": 100,
             "item": {"n": "{index}", "prev": "{previous_index}", "label": "{path.branch}-{index}"},
             "response": {"branch": "{path.branch}"}},
            {"name": "slowpay", "kind": "effect", "method": "POST", "path": "/slowpay", "description": "Slow pay.",
             "latency": "2s", "required": ["reference"], "reference_field": "reference",
             "response": {"ok": True}, "failure_modes": ["unavailable"]},
            {"name": "tagged", "kind": "effect", "method": "POST", "path": "/tagged", "description": "Tagged.",
             "required": ["reference"], "reference_field": "reference", "key_fields": ["tag"],
             "response": {"ok": True}},
            {"name": "model", "kind": "chat_completions", "method": "POST", "path": "/v1/chat/completions",
             "description": "Model.", "default_reply": "Hello there friend.", "token_interval": "10ms",
             "script": [{"if_contains": "book", "tool_call": {"name": "book_flight", "arguments": {"flight": "X1"}}}]},
        ],
    }],
    "faults": [{"service": "shop", "endpoint": "pay", "mode": "declined", "match": {"order": "bad"}}],
}
FAILURES = []


def check(name, condition, detail=""):
    print(("ok    " if condition else "FAIL  ") + name + ("" if condition else f": {detail}"))
    if not condition:
        FAILURES.append(name)


def call(base, method, path, body=None, timeout=10):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(base + path, data=data, method=method,
                                     headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read() or b"{}")


def main():
    tmp = Path(tempfile.mkdtemp(prefix="dexskills-mocktest.", dir="/tmp"))
    spec_path, log, port_file = tmp / "services.json", tmp / "log.jsonl", tmp / "port"
    spec_path.write_text(json.dumps(SPEC))
    env = dict(os.environ, MOCK_TIME_SCALE="0.1", MOCK_MAX_DELAY_SECONDS="0.5")
    server = subprocess.Popen([sys.executable, str(HERE / "server.py"), "serve", str(spec_path), "--log", str(log),
                               "--port-file", str(port_file)], env=env)
    try:
        for _ in range(100):
            if port_file.exists():
                break
            time.sleep(0.05)
        base = f"http://127.0.0.1:{port_file.read_text().strip()}"

        started = time.time()
        status, first = call(base, "POST", "/pay", {"reference": "r1", "order": "o1"})
        elapsed = time.time() - started
        check("effect applies", status == 200 and first["order"] == "o1", first)
        check("latency scaled (100ms x 0.1)", 0.005 <= elapsed < 0.5, elapsed)
        status, again = call(base, "POST", "/pay", {"reference": "r1", "order": "o1"})
        check("same reference returns the original result", again == first, again)
        status, other = call(base, "POST", "/pay", {"reference": "r2", "order": "o1"})
        check("new reference applies again", other["payment"] != first["payment"], other)
        status, body = call(base, "POST", "/pay", {"order": "o1"})
        check("missing reference is a bad request", status == 400, body)
        status, body = call(base, "POST", "/pay", {"reference": "r3", "order": "bad"})
        check("static fault by request field", status == 422 and body["error"] == "declined", body)

        status, body = call(base, "POST", "/_control/faults", {"service": "shop", "endpoint": "pay",
                                                                "mode": "unavailable", "count": 1})
        check("register a fault", status == 200, body)
        status, body = call(base, "POST", "/pay", {"reference": "r4", "order": "o4"})
        check("unavailable once", status == 503, body)
        status, body = call(base, "POST", "/pay", {"reference": "r4", "order": "o4"})
        check("then succeeds", status == 200, body)
        status, body = call(base, "POST", "/_control/faults", {"service": "shop", "endpoint": "slow",
                                                                "mode": "unavailable", "count": 1})
        check("undocumented failure mode refused", status == 400, body)
        call(base, "POST", "/_control/faults", {"service": "shop", "endpoint": "pay",
                                                "mode": "timeout_after_apply", "count": 1})
        status, body = call(base, "POST", "/pay", {"reference": "r5", "order": "o5"})
        check("timeout after apply returns 504", status == 504, body)
        status, body = call(base, "POST", "/pay", {"reference": "r5", "order": "o5"})
        check("retry after the timeout is a duplicate with the stored result", status == 200 and "payment" in body,
              body)
        call(base, "POST", "/_control/faults", {"service": "shop", "endpoint": "pay", "mode": "unavailable",
                                                "for": "2s"})
        codes = [call(base, "POST", "/pay", {"reference": "r6", "order": "o6"})[0] for _ in range(2)]
        time.sleep(0.3)
        later = call(base, "POST", "/pay", {"reference": "r6", "order": "o6"})[0]
        check("outage for a duration (2s x 0.1)", codes == [503, 503] and later == 200, (codes, later))

        status, case = call(base, "POST", "/cases", {"reference": "v1"})
        number = case["case_number"]
        status, body = call(base, "GET", f"/cases/{number}")
        check("record status starts received", body.get("status") == "received", body)
        time.sleep(0.25)
        status, body = call(base, "GET", f"/cases/{number}")
        check("record status moves on (timeline compressed to the cap)", body.get("status") == "in_review", body)
        time.sleep(0.3)
        status, body = call(base, "GET", f"/cases/{number}")
        check("record status reaches the final choice", body.get("status") == "approved", body)
        call(base, "POST", f"/cases/{number}/withdraw", {})
        status, body = call(base, "GET", f"/cases/{number}")
        check("record update overrides the status", body.get("status") == "withdrawn", body)
        status, body = call(base, "GET", "/cases/nope")
        check("unknown record is 404", status == 404, body)

        status, body = call(base, "POST", "/undo", {"reference": "u1", "original": "r1"})
        status2, body2 = call(base, "POST", "/undo", {"reference": "u2", "original": "never"})
        check("undo of an applied operation and of a never-applied one both answer 200",
              status == 200 and status2 == 200, (body, body2))
        pages, cursor = [], None
        for _ in range(5):
            path = "/export/north" + (f"?cursor={cursor}" if cursor else "")
            status, page = call(base, "GET", path)
            pages.append(page)
            cursor = page.get("next_cursor")
            if cursor is None:
                break
        numbers = [record["n"] for page in pages for record in page["records"]]
        check("paged export: 3 pages, all items in order, typed values",
              len(pages) == 3 and numbers == [1, 2, 3, 4, 5] and pages[0]["records"][0]["prev"] is None
              and pages[0]["records"][1]["prev"] == 1 and pages[2]["records"][0]["label"] == "north-5"
              and pages[0]["branch"] == "north", pages)
        status, body = call(base, "GET", "/export/north?cursor=bogus")
        check("paged export: unknown cursor is a bad request", status == 400, body)
        status, south = call(base, "GET", "/export/south")
        status, north_again = call(base, "GET", "/export/north")
        check("paged export: another list key gets its own numbers; a re-read is stable",
              south["records"][0]["n"] == 101 and south["records"][1]["prev"] == 101
              and north_again == pages[0], (south, north_again))

        # S1: a fault is taken on arrival, so an outage shorter than the call still fails it.
        call(base, "POST", "/_control/faults", {"service": "shop", "endpoint": "slowpay", "mode": "unavailable",
                                                "for": "1s"})
        started = time.time()
        status, body = call(base, "POST", "/slowpay", {"reference": "s1"})
        check("outage shorter than the call fails a call started inside it, at once",
              status == 503 and time.time() - started < 0.15, (status, time.time() - started))
        time.sleep(0.15)
        status, body = call(base, "POST", "/slowpay", {"reference": "s1"})
        check("after the outage the slow call succeeds", status == 200, body)
        call(base, "POST", "/_control/faults", {"service": "shop", "endpoint": "slowpay", "mode": "unavailable",
                                                "for": "100h"})
        status, body = call(base, "POST", "/slowpay", {"reference": "s2"})
        check("outage and latency both at the cap: the call inside the outage fails", status == 503, body)
        call(base, "DELETE", "/_control/faults")
        call(base, "POST", "/tagged", {"reference": "t1"})
        call(base, "POST", "/tagged", {"reference": "t2"})

        # Jobs: running, then the timeline's result; a stop works only while running.
        call(base, "POST", "/jobs", {"reference": "j1-a", "job": "j1"})
        call(base, "POST", "/jobs", {"reference": "j2-a", "job": "j2"})
        call(base, "POST", "/_control/faults", {"service": "shop", "endpoint": "start_job", "mode": "job_fails",
                                                "count": 1})
        status_j3, body_j3 = call(base, "POST", "/jobs", {"reference": "j3-a", "job": "j3"})
        joined = call(base, "POST", "/jobs", {"reference": "j2-b", "job": "j2"})[1]
        pending_stop = call(base, "POST", "/jobs/j4/stop", {})
        preempted = call(base, "POST", "/jobs", {"reference": "j4-a", "job": "j4"})[1]
        check("job: a new reference while the job runs joins it; a stop before the start ends it on arrival",
              joined["status"] == "running" and pending_stop[0] == 200 and preempted["status"] == "stopped"
              and call(base, "GET", "/jobs/j4")[1]["status"] == "stopped", (joined, pending_stop, preempted))
        running = call(base, "GET", "/jobs/j1")[1]
        stopped = call(base, "POST", "/jobs/j1/stop", {})[1]
        time.sleep(0.35)
        done = call(base, "GET", "/jobs/j2")[1]
        late_stop = call(base, "POST", "/jobs/j2/stop", {})[1]
        failed = call(base, "GET", "/jobs/j3")[1]
        check("job: running, stop while running, result after the timeline",
              running["status"] == "running" and stopped["status"] == "stopped"
              and call(base, "GET", "/jobs/j1")[1]["status"] == "stopped" and done == {"status": "done", "count": 120},
              (running, stopped, done))
        check("job: a stop after the end changes nothing", late_stop["status"] == "done", late_stop)
        check("job: a record_final fault answers as usual and ends the job with that result",
              status_j3 == 200 and body_j3["status"] == "running" and failed["status"] == "failed", (body_j3, failed))
        same_ref = call(base, "POST", "/jobs", {"reference": "j3-a", "job": "j3"})[1]
        call(base, "POST", "/jobs", {"reference": "j3-b", "job": "j3"})
        retried = call(base, "GET", "/jobs/j3")[1]
        check("job: after a failure the same reference repeats the old start; a new reference starts again",
              same_ref["status"] == "running" and retried["status"] == "running", (same_ref, retried))

        port = int(port_file.read_text())
        sock = socket.create_connection(("127.0.0.1", port))
        sock.sendall(b"GET /slow HTTP/1.1\r\nHost: x\r\n\r\n")
        time.sleep(0.1)
        sock.close()
        time.sleep(0.3)

        status, body = call(base, "POST", "/v1/chat/completions",
                            {"model": "m", "messages": [{"role": "user", "content": "please book it"}]})
        check("chat tool call", body["choices"][0]["message"]["tool_calls"][0]["function"]["name"] == "book_flight",
              body)
        request = urllib.request.Request(base + "/v1/chat/completions", method="POST",
                                         data=json.dumps({"model": "m", "stream": True,
                                                          "messages": [{"role": "user", "content": "hi"}]}).encode(),
                                         headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=10) as response:
            text = response.read().decode()
        words = "".join(json.loads(line[6:])["choices"][0]["delta"].get("content", "")
                        for line in text.splitlines() if line.startswith("data: {"))
        check("chat stream", words == "Hello there friend." and text.rstrip().endswith("[DONE]"), text[-200:])

        entries = [json.loads(line) for line in log.read_text().splitlines()]
        applied = [e for e in entries if e.get("endpoint") == "pay" and e.get("applied")]
        check("log: applied pay calls", len(applied) == 5, [e.get("reference") for e in applied])
        check("log: duplicate outcome", any(e.get("outcome") == "duplicate" for e in entries))
        check("log: keys recorded", all(e.get("keys", {}).get("order") for e in applied))
        undo_outcomes = {e["reference"]: (e["outcome"], e["applied"]) for e in entries if e.get("endpoint") == "undo"}
        check("log: undo of a never-applied operation is no_op, not applied",
              undo_outcomes == {"u1": ("applied", True), "u2": ("no_op", False)}, undo_outcomes)
        stop_outcomes = [e["outcome"] for e in entries if e.get("endpoint") == "stop_job"]
        check("log: early stop pending, stop while running applied, late stop no_op",
              stop_outcomes == ["pending_until_start", "applied", "no_op"], stop_outcomes)
        start_outcomes = {e["reference"]: e["outcome"] for e in entries if e.get("endpoint") == "start_job"}
        check("log: start outcomes", start_outcomes.get("j2-b") == "duplicate_active"
              and start_outcomes.get("j4-a") == "cancelled_in_advance" and start_outcomes.get("j3-b") == "applied",
              start_outcomes)
        check("log: client abort", any(e.get("outcome") == "aborted_by_client" and e["endpoint"] == "slow"
                                       for e in entries), [e.get("outcome") for e in entries])
        summary = subprocess.run([sys.executable, str(HERE / "summarize-log.py"), str(log)],
                                 capture_output=True, text=True)
        check("summary runs and flags the key with two applications",
              summary.returncode == 0 and "o1" in summary.stdout, summary.stdout + summary.stderr)
        summary_json = json.loads(subprocess.run([sys.executable, str(HERE / "summarize-log.py"), str(log), "--json"],
                                                 capture_output=True, text=True).stdout)
        check("summary counts applied calls without a business key as unclassifiable",
              summary_json["unclassifiable_applied"].get("shop.tagged") == 2, summary_json["unclassifiable_applied"])
        check("log: every line has a request_id",
              all(e.get("request_id") for e in entries if e.get("service") != "_control"))
    finally:
        server.terminate()
        server.wait()
    check_shutdown_during_hold(tmp, spec_path)


def check_shutdown_during_hold(tmp, spec_path):
    """S2: SIGTERM while an applied call holds before its 504 still logs the effect."""
    log, port_file = tmp / "log2.jsonl", tmp / "port2"
    env = dict(os.environ, MOCK_TIME_SCALE="0.1")
    env.pop("MOCK_MAX_DELAY_SECONDS", None)
    server = subprocess.Popen([sys.executable, str(HERE / "server.py"), "serve", str(spec_path), "--log", str(log),
                               "--port-file", str(port_file)], env=env)
    try:
        for _ in range(100):
            if port_file.exists():
                break
            time.sleep(0.05)
        base = f"http://127.0.0.1:{port_file.read_text().strip()}"
        call(base, "POST", "/_control/faults", {"service": "shop", "endpoint": "pay", "mode": "timeout_after_apply",
                                                "count": 1})
        def pay_and_lose_the_answer():
            try:
                call(base, "POST", "/pay", {"reference": "h1", "order": "h"}, 20)
            except OSError:
                pass  # The server stops before it answers.

        worker = threading.Thread(target=pay_and_lose_the_answer)
        worker.start()
        time.sleep(0.6)
    finally:
        server.terminate()
        server.wait()
    worker.join(5)
    entries = [json.loads(line) for line in log.read_text().splitlines()]
    pay = [e for e in entries if e.get("endpoint") == "pay"]
    check("shutdown during a hold logs the applied call as in_flight_at_shutdown",
          len(pay) == 1 and pay[0]["outcome"] == "in_flight_at_shutdown" and pay[0]["applied"] is True, pay)
    print("ALL OK" if not FAILURES else f"{len(FAILURES)} FAILED")
    sys.exit(1 if FAILURES else 0)


if __name__ == "__main__":
    main()
