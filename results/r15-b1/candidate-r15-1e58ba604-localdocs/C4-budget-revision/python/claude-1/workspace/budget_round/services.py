"""Thin HTTP client for the provided approval and spreadsheet services."""
import json
import os
import urllib.error
import urllib.request


class ServiceUnavailable(Exception):
    pass


class AdjustmentObsolete(Exception):
    pass


def _post(path: str, body: dict, timeout: float) -> dict:
    base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    req = urllib.request.Request(
        base + path, data=json.dumps(body).encode(), method="POST",
        headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            payload = json.loads(e.read() or b"{}")
        except ValueError:
            payload = {}
        if e.code == 409 and payload.get("outcome") == "obsolete":
            raise AdjustmentObsolete(payload.get("error", "obsolete")) from None
        raise ServiceUnavailable(f"HTTP {e.code}: {payload.get('error')}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise ServiceUnavailable(str(e)) from None


# Documented durations: approval <= 4h, compute <= 5min, open/save a few seconds.
def check_approval(department: str, amount: float) -> str:
    r = _post("/approvals/checks", {"department": department, "amount_usd": amount}, 4 * 3600 + 900)
    return str(r.get("result"))


def open_draft(department: str, amount: float) -> None:
    _post("/spreadsheet/revision-drafts", {"department": department, "amount_usd": amount}, 60)


def compute(department: str) -> None:
    _post("/spreadsheet/revision-drafts/compute", {"department": department}, 480)


def save(department: str) -> int | None:
    return _post("/spreadsheet/revision-drafts/save", {"department": department}, 60).get("sheet_version")
