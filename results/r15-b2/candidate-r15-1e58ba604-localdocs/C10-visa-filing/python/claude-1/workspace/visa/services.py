"""HTTP client for the provided consulate portal and notification services."""
import json
import os
import urllib.error
import urllib.request


class ServiceError(Exception):
    pass


def _call(method: str, path: str, body: dict | None = None) -> dict:
    base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        base + path, data=data, method=method, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        raise ServiceError(f"{method} {path} -> {e.code} {e.read().decode(errors='replace')}") from e
    except (urllib.error.URLError, TimeoutError) as e:
        raise ServiceError(f"{method} {path} failed: {e}") from e


def submit_application(reference: str, application_number: str, traveler: str, documents: list[str]) -> str:
    r = _call("POST", "/portal/applications", {
        "reference": reference, "application_number": application_number,
        "traveler": traveler, "documents": documents,
    })
    return r["case_number"]


def check_status(case_number: str) -> str:
    return _call("GET", f"/portal/cases/{case_number}/security-check")["status"]


def withdraw_case(case_number: str) -> None:
    _call("POST", f"/portal/cases/{case_number}/withdrawal", {})


def notify_staff(application_number: str, message: str) -> None:
    _call("POST", "/notifications/staff", {"application_number": application_number, "message": message})


def notify_traveler(application_number: str, traveler: str, message: str) -> None:
    _call("POST", "/notifications/travelers",
          {"application_number": application_number, "traveler": traveler, "message": message})
