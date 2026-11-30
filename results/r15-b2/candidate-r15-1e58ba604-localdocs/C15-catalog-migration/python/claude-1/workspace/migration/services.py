"""HTTP access to the provided old catalog export and new catalog."""
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass


@dataclass(frozen=True)
class CatalogRecord:
    record_number: int
    title: str
    refers_to_record_number: int | None = None


@dataclass(frozen=True)
class ExportPage:
    records: list[CatalogRecord]
    next_cursor: str | None


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def _call(req: urllib.request.Request, timeout: float) -> dict:
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:  # surface the service's error text; Dex retries the Step
        raise RuntimeError(f"{req.full_url}: HTTP {e.code}: {e.read()[:300]!r}") from e


def fetch_export_page(branch_id: str, cursor: str | None) -> ExportPage:
    url = f"{_base()}/old-catalog/branches/{urllib.parse.quote(branch_id, safe='')}/export"
    if cursor is not None:
        url += "?" + urllib.parse.urlencode({"cursor": cursor})
    # The export can take up to a minute per page.
    body = _call(urllib.request.Request(url), timeout=180)
    return ExportPage(
        records=[
            CatalogRecord(r["record_number"], r["title"], r.get("refers_to_record_number"))
            for r in body["records"]
        ],
        next_cursor=body.get("next_cursor"),
    )


def write_record(branch_id: str, record: CatalogRecord) -> None:
    """Idempotent: the new catalog ignores a repeated record_number."""
    payload = json.dumps(
        {
            "record_number": record.record_number,
            "branch_id": branch_id,
            "title": record.title,
            "refers_to_record_number": record.refers_to_record_number,
        }
    ).encode()
    req = urllib.request.Request(
        f"{_base()}/new-catalog/records",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    _call(req, timeout=30)
