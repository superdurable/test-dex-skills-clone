"""Thin HTTP client for the provided home-visit service (base URL from DEX_TEST_SERVICES_URL)."""
import json
import os
import urllib.error
import urllib.parse
import urllib.request

CALL_TIMEOUT_SECONDS = 15


def _call(method: str, path: str, body: dict | None = None) -> dict:
    base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        base + path, data=data, method=method, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(request, timeout=CALL_TIMEOUT_SECONDS) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"visit service {method} {path}: HTTP {error.code} {error.read()[:200]!r}") from error


def book_visit(reference: str, visit_number: str, application_number: str, applicant: str, animal: str) -> str:
    """Book (idempotent per reference); returns the visit status."""
    body = {"reference": reference, "visit_number": visit_number}
    if application_number:
        body["application_number"] = application_number
    if applicant:
        body["applicant"] = applicant
    if animal:
        body["animal"] = animal
    return _call("POST", "/visits/home-visits", body)["status"]


def visit_status(visit_number: str) -> str:
    return _call("GET", "/visits/home-visits/" + urllib.parse.quote(visit_number, safe=""))["status"]


def cancel_visit(visit_number: str) -> str:
    """Cancel (idempotent); a finished visit keeps its pass/fail status."""
    return _call("POST", "/visits/home-visits/" + urllib.parse.quote(visit_number, safe="") + "/cancellation")["status"]
