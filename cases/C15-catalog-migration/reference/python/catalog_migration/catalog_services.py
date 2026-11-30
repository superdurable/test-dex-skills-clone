"""Clients of the provided old-catalog export and new-catalog services (see SERVICES.md)."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any
from urllib.parse import quote

EXPORT_PAGE_SIZE = 500
# A write answers in under a second; the client timeout only guards a hung connection.
CATALOG_WRITE_TIMEOUT_SECONDS = 30


@dataclass(frozen=True)
class CatalogRecord:
    record_number: int = field(metadata={"dex_json_name": "recordNumber"})
    title: str
    # An earlier record this one refers to, such as the series it belongs to.
    refers_to_record_number: int | None = field(
        default=None, metadata={"dex_json_name": "refersToRecordNumber"}
    )


@dataclass(frozen=True)
class ExportPage:
    records: list[CatalogRecord]
    # The cursor of the next page; None on the last page.
    next_page_cursor: str | None = None


class CatalogServiceError(Exception):
    """A failed service call; the Step raises it so Dex retries the Execute."""


def call_catalog_service(
    method: str, path: str, body: dict[str, Any] | None, timeout_seconds: float
) -> dict[str, Any]:
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "").rstrip("/")
    if not base_url:
        raise CatalogServiceError("DEX_TEST_SERVICES_URL is not set")
    request = urllib.request.Request(
        base_url + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as error:
        raise CatalogServiceError(f"{method} {path}: HTTP {error.code} {error.read()!r}") from error
    except (urllib.error.URLError, TimeoutError) as error:
        raise CatalogServiceError(f"{method} {path}: {error}") from error


class OldCatalogExport:
    def fetch_export_page(self, branch_id: str, page_cursor: str, timeout: timedelta) -> ExportPage:
        """Returns one page of the branch's export; an empty cursor is the first page.

        The client is blocking and cannot see the handler's cancellation, so it sends the
        request with this client timeout.
        """
        path = f"/old-catalog/branches/{quote(branch_id, safe='')}/export"
        if page_cursor:
            path += f"?cursor={quote(page_cursor, safe='')}"
        answer = call_catalog_service("GET", path, None, timeout.total_seconds())
        records = [
            CatalogRecord(
                record_number=int(record["record_number"]),
                title=str(record["title"]),
                refers_to_record_number=record.get("refers_to_record_number"),
            )
            for record in answer["records"]
        ]
        return ExportPage(records=records, next_page_cursor=answer.get("next_cursor"))


class NewCatalog:
    def write_record(self, record_number: int, record: CatalogRecord) -> None:
        """Writes one record; the catalog ignores a repeated write of the same record number."""
        call_catalog_service(
            "POST",
            "/new-catalog/records",
            {
                "record_number": record_number,
                "title": record.title,
                "refers_to_record_number": record.refers_to_record_number,
            },
            CATALOG_WRITE_TIMEOUT_SECONDS,
        )
