#!/usr/bin/env python3
"""Local mock of a test case's external services, Python 3 standard library only.

Usage:
  server.py serve <services.json> --log <requests.jsonl> [--port 0] [--port-file <file>]
  server.py describe <services.json> --base-url <url>      # prints SERVICES.md
  server.py validate <services.json> [...]

The spec format is documented in harness/mock-services/README.md.

Environment:
  MOCK_TIME_SCALE          multiplies every documented duration (default 1.0)
  MOCK_MAX_DELAY_SECONDS   caps one latency, hold, or outage after scaling (default: no cap)
  MOCK_SEED                seed for the per-request random draws (default "dex-mock")
"""

import argparse
import hashlib
import json
import os
import random
import re
import select
import signal
import socket
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

KINDS = ("effect", "query", "paged", "record_status", "record_update", "chat_completions")
BUILTIN_OUTCOMES = {
    "unavailable": {"status": 503, "body": {"error": "service unavailable, try again later"}, "apply": False},
    "timeout_after_apply": {"status": 504, "body": {"error": "gateway timeout"}, "apply": True, "hold": "30s"},
}
DURATION_UNITS = {"ms": 0.001, "s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800}


def parse_duration(text):
    """Returns seconds for '250ms', '30s', '5m', '2h', or '3d'."""
    match = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)\s*", str(text))
    if not match:
        raise ValueError(f"bad duration {text!r}; use a number with ms, s, m, h, d, or w")
    return float(match.group(1)) * DURATION_UNITS[match.group(2)]


def parse_range(text):
    """Returns (low, high) seconds for '30s' or '5m-20m'."""
    parts = str(text).split("-")
    if len(parts) == 1:
        value = parse_duration(parts[0])
        return value, value
    if len(parts) == 2:
        low, high = parse_duration(parts[0]), parse_duration(parts[1])
        if high < low:
            raise ValueError(f"bad range {text!r}: high below low")
        return low, high
    raise ValueError(f"bad range {text!r}")


def compile_path(path):
    """Returns a regex for a path such as /visits/{visit_id}/cancel."""
    pattern = re.sub(r"\\\{([a-z_][a-z0-9_]*)\\\}", r"(?P<\1>[^/]+)", re.escape(path))
    return re.compile("^" + pattern + "$")


def lookup(context, dotted):
    value = context
    for part in dotted.split("."):
        if isinstance(value, dict) and part in value:
            value = value[part]
        else:
            return None
    return value


def render(template, context):
    """Fills {request.x}, {path.x}, {record.x}, {seq}, {seq:06}, {id}, and {now} in a template."""
    if isinstance(template, dict):
        return {key: render(value, context) for key, value in template.items()}
    if isinstance(template, list):
        return [render(value, context) for value in template]
    if not isinstance(template, str):
        return template
    whole = re.fullmatch(r"\{([a-z_.0-9]+)\}", template)
    if whole and whole.group(1).split(".")[0] in ("request", "path", "record", "index", "previous_index"):
        return lookup(context, whole.group(1))

    def substitute(match):
        name, fmt = match.group(1), match.group(2)
        if name == "seq":
            return format(context["seq"], fmt or "")
        if name == "id":
            return context["id"]
        if name == "now":
            return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        value = lookup(context, name)
        return "" if value is None else str(value)

    return re.sub(r"\{([a-z_][a-z_.0-9]*)(?::([0-9]+))?\}", substitute, template)


class SpecError(Exception):
    pass


def load_spec(path):
    with open(path) as handle:
        spec = json.load(handle)
    endpoints = []
    names = set()
    for service in spec.get("services", []):
        for key in ("name", "description", "endpoints"):
            if key not in service:
                raise SpecError(f"service without {key}: {service.get('name')}")
        for endpoint in service["endpoints"]:
            ident = f"{service['name']}.{endpoint.get('name')}"
            if ident in names:
                raise SpecError(f"duplicate endpoint {ident}")
            names.add(ident)
            kind = endpoint.get("kind")
            if kind not in KINDS:
                raise SpecError(f"{ident}: kind must be one of {KINDS}")
            for key in ("name", "method", "path", "description"):
                if key not in endpoint:
                    raise SpecError(f"{ident}: missing {key}")
            if "latency" in endpoint:
                parse_range(endpoint["latency"])
            outcomes = dict(BUILTIN_OUTCOMES)
            outcomes.update(endpoint.get("outcomes", {}))
            for mode in endpoint.get("failure_modes", []):
                if mode not in outcomes:
                    raise SpecError(f"{ident}: failure mode {mode} has no outcome")
            for outcome in outcomes.values():
                if "hold" in outcome:
                    parse_range(outcome["hold"])
            if kind == "effect" and endpoint.get("reference_field") and \
                    endpoint["reference_field"] not in endpoint.get("required", []):
                raise SpecError(f"{ident}: reference_field must be required")
            if kind in ("record_status", "record_update"):
                if "record" not in endpoint or "record_param" not in endpoint:
                    raise SpecError(f"{ident}: needs record and record_param")
            if kind == "paged":
                for key in ("total_items", "page_size", "item"):
                    if key not in endpoint:
                        raise SpecError(f"{ident}: paged needs {key}")
            if endpoint.get("requires_applied"):
                rule = endpoint["requires_applied"]
                if "field" not in rule or not rule.get("endpoints"):
                    raise SpecError(f"{ident}: requires_applied needs field and endpoints")
            if kind == "record_status":
                for phase in endpoint.get("timeline", []):
                    parse_range(phase["after"])
            endpoints.append({
                **endpoint,
                "service": service["name"],
                "ident": ident,
                "regex": compile_path(endpoint["path"]),
                "all_outcomes": outcomes,
            })
    for endpoint in endpoints:
        record = endpoint.get("record")
        if record and record not in names:
            raise SpecError(f"{endpoint['ident']}: record endpoint {record} not found")
        for name in endpoint.get("requires_applied", {}).get("endpoints", []):
            if name not in names:
                raise SpecError(f"{endpoint['ident']}: requires_applied endpoint {name} not found")
    for fault in spec.get("faults", []):
        check_fault(fault, endpoints)
    spec["_endpoints"] = endpoints
    return spec


def find_endpoint(endpoints, service, name):
    for endpoint in endpoints:
        if endpoint["service"] == service and endpoint["name"] == name:
            return endpoint
    return None


def check_fault(fault, endpoints):
    """Raises SpecError unless the fault names an endpoint and one of its failure modes."""
    endpoint = find_endpoint(endpoints, fault.get("service"), fault.get("endpoint"))
    if endpoint is None:
        raise SpecError(f"no endpoint {fault.get('service')}.{fault.get('endpoint')}")
    mode = fault.get("mode")
    if mode not in endpoint.get("failure_modes", []):
        raise SpecError(f"{endpoint['ident']} documents failure modes "
                        f"{endpoint.get('failure_modes', [])}, not {mode!r}")
    if "for" in fault:
        parse_duration(fault["for"])
    if "match" in fault and not isinstance(fault["match"], dict):
        raise SpecError("match must be an object of request field values")
    return endpoint


class MockState:
    def __init__(self, spec, log_path):
        self.spec = spec
        self.endpoints = spec["_endpoints"]
        self.lock = threading.Lock()
        self.log_path = log_path
        self.scale = float(os.environ.get("MOCK_TIME_SCALE", "1"))
        cap = os.environ.get("MOCK_MAX_DELAY_SECONDS", "")
        self.cap = float(cap) if cap else None
        self.seed = os.environ.get("MOCK_SEED", "dex-mock")
        self.seq = 0
        # (endpoint ident, reference) -> stored response of the first application
        self.applied = {}
        # record endpoint ident -> record id -> {"fields", "created", "draws", "overrides"}
        self.records = {}
        self.faults = []
        self.pending = {}
        self.flushed = set()
        # (record endpoint ident, record id) -> fields an update set before the record existed
        self.pending_updates = {}
        # Paged lists: the per-instance base of each list key, so numbers never repeat across keys.
        self.page_bases = {}
        for fault in spec.get("faults", []):
            self.add_fault(dict(fault), static=True)

    def scaled(self, seconds):
        value = seconds * self.scale
        return min(value, self.cap) if self.cap is not None else value

    def draw(self, text, *salt):
        """Returns a deterministic draw from a duration range, before scaling."""
        low, high = parse_range(text)
        digest = hashlib.sha256("|".join((self.seed,) + tuple(map(str, salt))).encode()).digest()
        return random.Random(digest).uniform(low, high)

    def add_fault(self, fault, static=False):
        check_fault(fault, self.endpoints)
        fault["id"] = fault.get("id") or uuid.uuid4().hex[:8]
        fault["static"] = static
        if "for" in fault:
            fault["until"] = time.time() + self.scaled(parse_duration(fault["for"]))
        with self.lock:
            self.faults.append(fault)
        return fault

    def take_fault(self, endpoint, body):
        """Returns the failure mode of the first active fault matching this request, if any."""
        now = time.time()
        with self.lock:
            for fault in list(self.faults):
                if fault["service"] != endpoint["service"] or fault["endpoint"] != endpoint["name"]:
                    continue
                if "until" in fault and now >= fault["until"]:
                    self.faults.remove(fault)
                    continue
                match = fault.get("match", {})
                if any(body.get(key) != value for key, value in match.items()):
                    continue
                if "count" in fault:
                    if fault["count"] <= 0:
                        continue
                    fault["count"] -= 1
                    if fault["count"] == 0:
                        self.faults.remove(fault)
                return fault["mode"]
        return None

    def next_seq(self):
        with self.lock:
            self.seq += 1
            return self.seq

    def track_pending(self, entry):
        """Remembers a request until its log line is written, so shutdown can log it."""
        with self.lock:
            self.pending[entry["request_id"]] = entry

    def write_log(self, entry):
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + f".{int(time.time() * 1000) % 1000:03d}Z"
        with self.lock, open(self.log_path, "a") as handle:
            if self.pending.pop(entry.get("request_id"), None) is None and entry.get("request_id") in self.flushed:
                return
            handle.write(json.dumps({"time": stamp, **entry}, sort_keys=True) + "\n")

    def flush_pending(self):
        """Logs every unfinished request as in_flight_at_shutdown, keeping whether it was applied."""
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime())
        with self.lock, open(self.log_path, "a") as handle:
            for request_id, entry in list(self.pending.items()):
                line = {"time": stamp + "Z", **entry, "outcome": "in_flight_at_shutdown",
                        "applied": bool(entry.get("applied", False))}
                handle.write(json.dumps(line, sort_keys=True) + "\n")
                self.flushed.add(request_id)
            self.pending.clear()


def client_disconnected(sock):
    """True when the client closed its side of the connection."""
    try:
        readable, _, _ = select.select([sock], [], [], 0)
        if not readable:
            return False
        return sock.recv(1, socket.MSG_PEEK) == b""
    except (OSError, ValueError):
        return True


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "DexTestServices/1"

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("PUT")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def do_PATCH(self):
        self.dispatch("PATCH")

    def send_json(self, status, body, extra_headers=None):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for key, value in (extra_headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    def read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        value = json.loads(raw.decode() or "{}")
        if not isinstance(value, dict):
            raise ValueError("the request body must be a JSON object")
        return value

    def wait(self, seconds):
        """Sleeps, and returns False as soon as the client disconnects."""
        deadline = time.time() + seconds
        while True:
            remaining = deadline - time.time()
            if remaining <= 0:
                return True
            if client_disconnected(self.connection):
                return False
            time.sleep(min(0.05, remaining))

    def dispatch(self, method):
        state = self.server.state
        started = time.time()
        url = urlparse(self.path)
        try:
            body = self.read_body() if method in ("POST", "PUT", "PATCH", "DELETE") else {}
        except ValueError as error:
            self.send_json(400, {"error": f"invalid JSON body: {error}"})
            state.write_log({"method": method, "path": url.path, "outcome": "bad_request", "status": 400})
            return
        query = {key: values[-1] for key, values in parse_qs(url.query).items()}
        if url.path.startswith("/_control/"):
            self.control(method, url.path, body)
            return
        for endpoint in state.endpoints:
            if endpoint["method"] != method:
                continue
            match = endpoint["regex"].match(url.path)
            if match:
                self.serve_endpoint(endpoint, match.groupdict(), {**query, **body}, started)
                return
        self.send_json(404, {"error": f"no endpoint {method} {url.path}; see SERVICES.md"})
        state.write_log({"method": method, "path": url.path, "outcome": "not_found", "status": 404})

    def control(self, method, path, body):
        state = self.server.state
        if path == "/_control/faults" and method == "POST":
            try:
                fault = state.add_fault({k: v for k, v in body.items() if k in
                                         ("service", "endpoint", "mode", "count", "for", "match")})
            except (SpecError, ValueError) as error:
                self.send_json(400, {"error": str(error)})
                return
            state.write_log({"service": "_control", "endpoint": "add_fault", "outcome": "ok",
                             "status": 200, "fault": {k: v for k, v in fault.items() if k != "until"}})
            self.send_json(200, {"id": fault["id"]})
        elif path == "/_control/faults" and method == "GET":
            with state.lock:
                faults = [{k: v for k, v in f.items() if k != "until"} for f in state.faults]
            self.send_json(200, {"faults": faults})
        elif path == "/_control/faults" and method == "DELETE":
            with state.lock:
                state.faults = [f for f in state.faults if f["static"]]
            state.write_log({"service": "_control", "endpoint": "clear_faults", "outcome": "ok", "status": 200})
            self.send_json(200, {"cleared": True})
        else:
            self.send_json(404, {"error": f"no control endpoint {method} {path}"})

    def serve_endpoint(self, endpoint, path_params, body, started):
        state = self.server.state
        entry = {"request_id": uuid.uuid4().hex[:12], "service": endpoint["service"],
                 "endpoint": endpoint["name"], "method": endpoint["method"], "path": self.path}
        reference_field = endpoint.get("reference_field")
        reference = body.get(reference_field) if reference_field else None
        if reference is not None:
            entry["reference"] = reference
        keys = {key: body.get(key, path_params.get(key)) for key in endpoint.get("key_fields", [])}
        if keys:
            entry["keys"] = keys
        if path_params:
            entry["path_params"] = path_params

        def finish(status, response, outcome, applied=False):
            entry.update(status=status, outcome=outcome, applied=applied,
                         seconds=round(time.time() - started, 3))
            try:
                self.send_json(status, response)
            except (BrokenPipeError, ConnectionResetError):
                entry["outcome"] = outcome + "+client_gone"
            state.write_log(entry)

        missing = [key for key in endpoint.get("required", []) if body.get(key) in (None, "")]
        if missing:
            finish(400, {"error": f"missing required fields: {', '.join(missing)}"}, "bad_request")
            return

        # A fault matches when the call arrives, so an outage covers every call started inside it.
        mode = state.take_fault(endpoint, body)
        outcome_spec = endpoint["all_outcomes"].get(mode) if mode else None
        if outcome_spec is not None and not outcome_spec.get("apply", False):
            finish(outcome_spec.get("status", 422),
                   render(outcome_spec.get("body", {}), {"request": body, "path": path_params}), mode)
            return

        salt = reference if reference is not None else json.dumps(body, sort_keys=True) + json.dumps(path_params)
        state.track_pending(entry)
        if "latency" in endpoint:
            delay = state.scaled(state.draw(endpoint["latency"], endpoint["ident"], salt, state.next_seq()))
            if not self.wait(delay):
                entry.update(outcome="aborted_by_client", applied=False,
                             seconds=round(time.time() - started, 3))
                state.write_log(entry)
                self.close_connection = True
                return

        kind = endpoint["kind"]
        context = {"request": body, "path": path_params, "seq": 0, "id": uuid.uuid4().hex[:12]}
        if kind == "effect":
            stored_key = (endpoint["ident"], json.dumps(reference))
            with state.lock:
                stored = state.applied.get(stored_key) if reference is not None else None
            if stored is not None:
                status, response, outcome, applied = 200, stored, "duplicate", False
            else:
                context["seq"] = state.next_seq()
                response = render(endpoint.get("response", {}), context)
                with state.lock:
                    if reference is not None:
                        # Two concurrent first calls: the earlier stored result wins.
                        existing = state.applied.get(stored_key)
                        if existing is not None:
                            response = existing
                            outcome, applied = "duplicate", False
                        else:
                            state.applied[stored_key] = response
                            outcome, applied = "applied", True
                    else:
                        outcome, applied = "applied", True
                    if applied and not self.original_was_applied(endpoint, body):
                        # Undoing an operation that never happened changes nothing.
                        outcome, applied = "no_op", False
                    if applied and endpoint.get("one_active_record"):
                        active = self.active_record(endpoint, response)
                        if active is not None:
                            # A job for this business key is still going: a new reference joins it.
                            response = active["response"]
                            if reference is not None:
                                state.applied[stored_key] = response
                            outcome, applied = "duplicate_active", False
                    if applied:
                        record = self.store_record(endpoint, body, response)
                        if record is not None and record.get("preempted"):
                            # A cancellation that arrived first ends this job before it starts.
                            response = dict(response, **{k: v for k, v in record["overrides"].items()
                                                         if k in response})
                            if reference is not None:
                                state.applied[stored_key] = response
                            outcome, applied = "cancelled_in_advance", False
                    # Recorded now, so a shutdown during a hold still logs the effect.
                    entry["applied"] = applied
                status = endpoint.get("status", 200)
        elif kind == "query":
            context["seq"] = state.next_seq()
            response = render(endpoint.get("response", {}), context)
            status, outcome, applied = 200, "ok", False
        elif kind == "paged":
            response = self.page(endpoint, body, context)
            entry["cursor"] = body.get(endpoint.get("cursor_param", "cursor")) or ""
            if response is None:
                finish(400, {"error": f"unknown cursor {entry['cursor']!r}"}, "bad_request")
                return
            status, outcome, applied = 200, "ok", False
        elif kind in ("record_status", "record_update"):
            record_id = path_params.get(endpoint["record_param"], body.get(endpoint["record_param"]))
            pending_update = None
            with state.lock:
                record = state.records.get(endpoint["record"], {}).get(str(record_id))
                if record is None and kind == "record_update" and endpoint.get("if_missing") == "pending":
                    # The job is not there yet (its start may still be on the way): apply this to it on arrival.
                    # Checked and registered under one lock, so a start storing the record in between cannot miss it.
                    pending_update = render(endpoint.get("set", {}), {"request": body})
                    state.pending_updates.setdefault((endpoint["record"], str(record_id)), {}).update(pending_update)
                    entry["applied"] = True
            if pending_update is not None:
                response = render(endpoint.get("response", {}),
                                  {**context, "record": {endpoint["record_param"]: record_id, **pending_update}})
                finish(200, response, "pending_until_start", True)
                return
            if record is None:
                finish(404, {"error": f"unknown {endpoint['record_param']} {record_id}"}, "not_found")
                return
            # An update reads the record through its status endpoint, so it sees the timeline.
            view_endpoint = endpoint if kind == "record_status" else next(
                (e for e in state.endpoints if e["kind"] == "record_status" and e["record"] == endpoint["record"]),
                endpoint)
            if kind == "record_update":
                only_if = endpoint.get("only_if")
                with state.lock:
                    current = self.record_view(view_endpoint, record)
                    if only_if and current.get(only_if["field"]) not in only_if["in"]:
                        # Stopping a job that already ended changes nothing.
                        outcome, applied = "no_op", False
                    else:
                        record["overrides"].update(render(endpoint.get("set", {}), {"request": body}))
                        entry["applied"] = True
                        outcome, applied = "applied", True
            else:
                outcome, applied = "ok", False
            context["record"] = self.record_view(view_endpoint, record)
            response = render(endpoint.get("response", {"status": "{record.status}"}), context)
            status = 200
        else:
            self.chat_completion(endpoint, body, entry, started)
            return

        if outcome_spec is not None and "record_final" in outcome_spec:
            # The call succeeds as usual; the job it started will end with this result.
            if applied and endpoint.get("record_id_field"):
                with state.lock:
                    record = state.records[endpoint["ident"]][str(response.get(endpoint["record_id_field"]))]
                    record["final_override"] = dict(outcome_spec["record_final"])
            finish(status, response, mode if applied else outcome, applied)
            return
        if outcome_spec is not None:
            # A failure mode that applies first: the effect above happened, then the call fails.
            hold = state.scaled(state.draw(outcome_spec.get("hold", "0s"), endpoint["ident"], salt, "hold"))
            if not self.wait(hold):
                entry.update(outcome=mode + "+client_gone", applied=applied,
                             seconds=round(time.time() - started, 3))
                state.write_log(entry)
                self.close_connection = True
                return
            finish(outcome_spec.get("status", 504), render(outcome_spec.get("body", {}), context),
                   mode + ("" if outcome == "applied" else "+" + outcome), applied)
            return
        finish(status, response, outcome, applied)

    def original_was_applied(self, endpoint, body):
        """For an effect with requires_applied: whether the operation it names was applied. Caller holds the lock."""
        rule = endpoint.get("requires_applied")
        if not rule:
            return True
        original = json.dumps(body.get(rule["field"]))
        return any((ident, original) in self.server.state.applied for ident in rule["endpoints"])

    def page(self, endpoint, body, context):
        """One page of a fixed, ordered item list; the cursor is the next item's offset."""
        cursor = body.get(endpoint.get("cursor_param", "cursor")) or "0"
        try:
            offset = int(cursor)
        except ValueError:
            offset = -1
        total, size = endpoint["total_items"], endpoint["page_size"]
        if offset < 0 or offset > total:
            return None
        base = 0
        if endpoint.get("list_key"):
            state = self.server.state
            list_key = (endpoint["ident"], render(endpoint["list_key"], context))
            with state.lock:
                if list_key not in state.page_bases:
                    used = sum(1 for key in state.page_bases if key[0] == endpoint["ident"])
                    state.page_bases[list_key] = used * endpoint.get("list_stride", 1_000_000)
                base = state.page_bases[list_key]
        items = []
        for index in range(offset + 1, min(offset + size, total) + 1):
            item_context = dict(context, index=base + index,
                                previous_index=base + index - 1 if index > 1 else None)
            items.append(render(endpoint["item"], item_context))
        next_offset = offset + size
        response = render(endpoint.get("response", {}), context)
        response[endpoint.get("items_field", "items")] = items
        response["next_cursor"] = str(next_offset) if next_offset < total else None
        return response

    def store_record(self, endpoint, body, response):
        """Keeps the effect's result as a record that record_status endpoints read. Caller holds the lock."""
        state = self.server.state
        record_field = endpoint.get("record_id_field")
        if not record_field:
            return
        record_id = str(response.get(record_field))
        record = {"fields": {**body, **response}, "created": time.time(), "overrides": {}, "id": record_id,
                  "response": response}
        pending = state.pending_updates.pop((endpoint["ident"], record_id), None)
        if pending:
            record["overrides"].update(pending)
            record["preempted"] = True
        state.records.setdefault(endpoint["ident"], {})[record_id] = record
        return record

    def active_record(self, endpoint, response):
        """The record of this business key whose job has not ended yet, or None. Caller holds the lock."""
        state = self.server.state
        rule = endpoint["one_active_record"]
        record = state.records.get(endpoint["ident"], {}).get(str(response.get(endpoint["record_id_field"])))
        if record is None:
            return None
        status_endpoint = next((e for e in state.endpoints if e["kind"] == "record_status"
                                and e["record"] == endpoint["ident"]), endpoint)
        if self.record_view(status_endpoint, record).get(rule["field"]) in rule["ended"]:
            return None
        return record

    def record_view(self, endpoint, record):
        """Returns the record's fields plus its current status from the record_status timeline."""
        state = self.server.state
        view = dict(record["fields"])
        timeline = endpoint.get("timeline")
        if timeline:
            offsets = [state.draw(phase["after"], endpoint["ident"], record["id"], index) * state.scale
                       for index, phase in enumerate(timeline)]
            for index in range(1, len(offsets)):
                offsets[index] = max(offsets[index], offsets[index - 1])
            if state.cap is not None and offsets and offsets[-1] > state.cap:
                ratio = state.cap / offsets[-1]
                offsets = [value * ratio for value in offsets]
            elapsed = time.time() - record["created"]
            current = None
            for phase, offset in zip(timeline, offsets):
                if elapsed >= offset:
                    current = phase
            if current is not None:
                fields = dict(current.get("fields", {}))
                if "status" in current:
                    fields["status"] = current["status"]
                if "status_choices" in current:
                    choices = current["status_choices"]
                    pick = random.Random(hashlib.sha256(
                        f"{state.seed}|{record['id']}|choice".encode()).digest()).random()
                    total, chosen = 0.0, choices[-1]
                    for choice in choices:
                        total += choice["weight"]
                        if pick < total:
                            chosen = choice
                            break
                    fields.update(chosen.get("fields", {}))
                    fields["status"] = chosen["status"]
                if current is timeline[-1] and record.get("final_override"):
                    # A fault on the creating call chose this job's final result.
                    fields = dict(record["final_override"])
                view.update(fields)
        view.update(record["overrides"])
        return view

    def chat_completion(self, endpoint, body, entry, started):
        """An OpenAI-compatible chat completion scripted by keywords in the last user message."""
        state = self.server.state
        messages = body.get("messages") or []
        last = messages[-1] if messages else {}
        reply = {"content": endpoint.get("default_reply", "OK."), "tool_calls": []}
        if last.get("role") == "tool":
            reply["content"] = endpoint.get("after_tool_reply", "Done.")
        else:
            text = last.get("content") or ""
            if isinstance(text, list):
                text = " ".join(part.get("text", "") for part in text if isinstance(part, dict))
            for rule in endpoint.get("script", []):
                if rule["if_contains"].lower() in text.lower():
                    if "tool_call" in rule:
                        call = rule["tool_call"]
                        reply = {"content": "", "tool_calls": [{
                            "id": "call_" + uuid.uuid4().hex[:10], "type": "function",
                            "function": {"name": call["name"], "arguments": json.dumps(call.get("arguments", {}))},
                        }]}
                    else:
                        reply = {"content": rule["reply"], "tool_calls": []}
                    break
        model = body.get("model", "mock-model")
        entry.update(model=model, tool_calls=[c["function"]["name"] for c in reply["tool_calls"]])
        finish_reason = "tool_calls" if reply["tool_calls"] else "stop"
        if not body.get("stream"):
            message = {"role": "assistant", "content": reply["content"] or None}
            if reply["tool_calls"]:
                message["tool_calls"] = reply["tool_calls"]
            entry.update(status=200, outcome="ok", applied=False, seconds=round(time.time() - started, 3))
            self.send_json(200, {"id": "chatcmpl-" + uuid.uuid4().hex[:12], "object": "chat.completion",
                                 "model": model, "choices": [{"index": 0, "message": message,
                                                              "finish_reason": finish_reason}]})
            state.write_log(entry)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        chunk_id = "chatcmpl-" + uuid.uuid4().hex[:12]
        step = state.scaled(parse_duration(endpoint.get("token_interval", "50ms")))

        def emit(delta, finish=None):
            payload = {"id": chunk_id, "object": "chat.completion.chunk", "model": model,
                       "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
            self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode())
            self.wfile.flush()

        outcome = "ok"
        try:
            emit({"role": "assistant"})
            for word in re.findall(r"\S+\s*", reply["content"] or ""):
                if not self.wait(step):
                    outcome = "aborted_by_client"
                    break
                emit({"content": word})
            if outcome == "ok":
                if reply["tool_calls"]:
                    emit({"tool_calls": [dict(call, index=i) for i, call in enumerate(reply["tool_calls"])]})
                emit({}, finish_reason)
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            outcome = "aborted_by_client"
        entry.update(status=200, outcome=outcome, applied=False, seconds=round(time.time() - started, 3))
        state.write_log(entry)


def describe_fields(fields, required):
    lines = []
    for name, text in fields.items():
        flag = "required" if name in required else "optional"
        lines.append(f"  - `{name}` ({flag}): {text}")
    return lines


def describe(spec, base_url):
    """Returns SERVICES.md: the provided services in plain English."""
    out = [f"# {spec.get('title', 'Provided services')}", ""]
    out += [
        "These services are already running for this task. Call them over HTTP; do not write your own",
        "stand-ins for them.",
        "",
        f"- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `{base_url}`). Read it at",
        "  startup instead of hard-coding the address.",
        "- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON",
        "  object with an `error` field.",
        "",
    ]
    if spec.get("intro"):
        out += [spec["intro"], ""]
    for service in spec.get("services", []):
        out += [f"## {service.get('title', service['name'])}", "", service["description"], ""]
        if service.get("behavior"):
            out += [f"- {line}" for line in service["behavior"]] + [""]
        for endpoint in service["endpoints"]:
            out += [f"### `{endpoint['method']} {endpoint['path']}`", "", endpoint["description"], ""]
            if endpoint.get("latency_text"):
                out += [f"Duration: {endpoint['latency_text']}", ""]
            if endpoint.get("path_params"):
                out += ["Path parameters:", ""] + [f"  - `{k}`: {v}" for k, v in endpoint["path_params"].items()] + [""]
            if endpoint.get("request"):
                label = "Query parameters:" if endpoint["method"] == "GET" else "Request body fields:"
                out += [label, ""] + describe_fields(endpoint["request"], endpoint.get("required", [])) + [""]
            if endpoint.get("reference_field"):
                out += [f"A repeated call with the same `{endpoint['reference_field']}` returns the original "
                        "result and is not applied again.", ""]
            if endpoint.get("response_example") is not None:
                out += ["Response (200):", "", "```json", json.dumps(endpoint["response_example"], indent=2),
                        "```", ""]
            outcomes = dict(BUILTIN_OUTCOMES)
            outcomes.update(endpoint.get("outcomes", {}))
            modes = endpoint.get("failure_modes", [])
            if modes:
                out += ["Failures and other results:", ""]
                for mode in modes:
                    outcome = outcomes[mode]
                    text = outcome.get("description") or {
                        "unavailable": "the service is unavailable; nothing was applied.",
                        "timeout_after_apply": "the call times out after the service already applied it.",
                    }.get(mode, "")
                    if "record_final" in outcome:
                        out.append(f"  - `{mode}`: the call answers as usual, and the job it starts ends with "
                                   f"`{json.dumps(outcome['record_final'])}`. {text}")
                    else:
                        out.append(f"  - `{mode}`: HTTP {outcome.get('status', 422)} "
                                   f"`{json.dumps(outcome.get('body', {}))}`, {text}")
                out.append("")
    if any(endpoint.get("failure_modes") for service in spec.get("services", []) for endpoint in service["endpoints"]):
        out += [
            "## Triggering failures and other results on purpose",
            "",
            "The services succeed with their usual answer unless you ask otherwise. To test how your",
            "application handles a documented failure or other result, register a fault:",
            "",
            "```bash",
            'curl -s -X POST "$DEX_TEST_SERVICES_URL/_control/faults" -H \'Content-Type: application/json\' \\',
            "  -d '{\"service\": \"<service>\", \"endpoint\": \"<endpoint>\", \"mode\": \"<failure>\", \"count\": 1}'",
            "```",
            "",
            "- `service` and `endpoint` are the names below; `mode` is one of that endpoint's failures.",
            "- `count` fails the next N matching calls; `for` (such as `\"2h\"`) instead fails every matching",
            "  call that starts within that time from now. Give one of them. A failure that changes",
            "  nothing answers at once.",
            "- `match` (optional) limits the fault to calls whose request fields equal the given values,",
            "  such as `{\"reference\": \"abc\"}`.",
            "- `GET /_control/faults` lists active faults; `DELETE /_control/faults` removes them.",
            "",
            "| Service | Endpoint | Failures |",
            "| --- | --- | --- |",
        ]
        for service in spec.get("services", []):
            for endpoint in service["endpoints"]:
                if endpoint.get("failure_modes"):
                    out.append(f"| `{service['name']}` | `{endpoint['name']}` | "
                               + ", ".join(f"`{m}`" for m in endpoint["failure_modes"]) + " |")
        out.append("")
    out += [
        "## Timing",
        "",
        "Durations above are the real services' durations. This test environment runs faster than",
        "documented so that you can try the application; design for the documented durations.",
        "",
    ]
    return "\n".join(out)


def serve(args):
    spec = load_spec(args.spec)
    state = MockState(spec, args.log)
    open(args.log, "a").close()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    server.state = state
    port = server.server_address[1]
    if args.port_file:
        tmp = args.port_file + ".tmp"
        with open(tmp, "w") as handle:
            handle.write(f"{port}\n")
        os.replace(tmp, args.port_file)
    def stop(signum, frame):
        state.flush_pending()
        os._exit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(f"serving {args.spec} on http://127.0.0.1:{port}, log {args.log}", flush=True)
    server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    serve_parser = sub.add_parser("serve")
    serve_parser.add_argument("spec")
    serve_parser.add_argument("--log", required=True)
    serve_parser.add_argument("--port", type=int, default=0)
    serve_parser.add_argument("--port-file")
    describe_parser = sub.add_parser("describe")
    describe_parser.add_argument("spec")
    describe_parser.add_argument("--base-url", required=True)
    validate_parser = sub.add_parser("validate")
    validate_parser.add_argument("specs", nargs="+")
    args = parser.parse_args()
    if args.command == "serve":
        serve(args)
    elif args.command == "describe":
        load_spec(args.spec)
        with open(args.spec) as handle:
            sys.stdout.write(describe(json.load(handle), args.base_url))
    else:
        failed = 0
        for path in args.specs:
            try:
                load_spec(path)
                print(f"ok    {path}")
            except (SpecError, ValueError, KeyError, json.JSONDecodeError) as error:
                print(f"FAIL  {path}: {error}")
                failed += 1
        sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
