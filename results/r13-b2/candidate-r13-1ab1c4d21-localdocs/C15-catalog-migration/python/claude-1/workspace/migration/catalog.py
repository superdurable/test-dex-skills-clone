"""HTTP access to the provided old-catalog export and new catalog services."""
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

FETCH_TIMEOUT_SECONDS = 150  # documented worst case is about a minute
WRITE_TIMEOUT_SECONDS = 30


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def _call(req: urllib.request.Request, timeout: float) -> dict[str, Any]:
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as err:
        raise RuntimeError(f"{req.full_url}: HTTP {err.code}: {err.read()[:200]!r}") from err


def fetch_page(branch_id: str, cursor: str | None) -> dict[str, Any]:
    url = f"{_base()}/old-catalog/branches/{urllib.parse.quote(branch_id, safe='')}/export"
    if cursor is not None:
        url += "?" + urllib.parse.urlencode({"cursor": cursor})
    return _call(urllib.request.Request(url), FETCH_TIMEOUT_SECONDS)


def write_record(branch_id: str, record_number: int, title: str, refers_to: int | None) -> None:
    """Idempotent: the new catalog ignores a repeated record_number."""
    body = json.dumps(
        {
            "record_number": record_number,
            "branch_id": branch_id,
            "title": title,
            "refers_to_record_number": refers_to,
        }
    ).encode()
    req = urllib.request.Request(
        f"{_base()}/new-catalog/records",
        data=body,
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    _call(req, WRITE_TIMEOUT_SECONDS)
