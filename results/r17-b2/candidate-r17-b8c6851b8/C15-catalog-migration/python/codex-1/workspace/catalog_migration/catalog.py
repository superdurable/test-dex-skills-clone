import asyncio
import json
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict
from urllib.parse import quote

import httpx


class CatalogRecord(TypedDict):
    record_number: int
    title: str
    refers_to_record_number: int | None


@dataclass(frozen=True)
class ExportPage:
    records: list[CatalogRecord]
    next_cursor: str | None


class CatalogRejectedError(Exception):
    """A catalog service returned a permanent HTTP error."""


def check_response(response: httpx.Response, operation: str) -> None:
    code = response.status_code
    if 400 <= code < 500 and code not in {408, 425, 429}:
        raise CatalogRejectedError(f"{operation} was rejected (HTTP {code})")
    response.raise_for_status()


class CatalogServices:
    def __init__(self, http: httpx.AsyncClient):
        self.http = http

    async def export_page(self, branch_id: str, cursor: str | None) -> ExportPage:
        params = {} if cursor is None else {"cursor": cursor}
        path = f"old-catalog/branches/{quote(branch_id, safe='')}/export"
        async with asyncio.timeout(70):
            response = await self.http.get(path, params=params, timeout=65)
        check_response(response, "Export page")
        payload = response.json()
        return ExportPage(payload["records"], payload["next_cursor"])

    async def write_record(self, branch_id: str, record: CatalogRecord) -> None:
        payload = {
            "branch_id": branch_id,
            "record_number": record["record_number"],
            "title": record["title"],
            "refers_to_record_number": record.get("refers_to_record_number"),
        }
        async with asyncio.timeout(5):
            response = await self.http.post("new-catalog/records", json=payload, timeout=4)
        check_response(response, f"Write record {record['record_number']}")


class PageSpool:
    """Immutable, on-disk export pages keyed by Dex run and export position."""

    def __init__(self, path: Path):
        self.path = path

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""
                CREATE TABLE IF NOT EXISTS export_pages (
                    run_id TEXT NOT NULL,
                    page_index INTEGER NOT NULL,
                    records TEXT NOT NULL,
                    next_cursor TEXT,
                    PRIMARY KEY (run_id, page_index)
                )
            """)

    def load(self, run_id: str, page_index: int) -> ExportPage | None:
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute(
                "SELECT records, next_cursor FROM export_pages "
                "WHERE run_id = ? AND page_index = ?",
                (run_id, page_index),
            ).fetchone()
        if row is None:
            return None
        return ExportPage(json.loads(row[0]), row[1])

    def save(self, run_id: str, page_index: int, page: ExportPage) -> ExportPage:
        with closing(sqlite3.connect(self.path)) as db, db:
            existing = db.execute(
                "INSERT INTO export_pages (run_id, page_index, records, next_cursor) "
                "VALUES (?, ?, ?, ?) ON CONFLICT(run_id, page_index) DO NOTHING",
                (run_id, page_index, json.dumps(page.records), page.next_cursor),
            )
            if existing.rowcount == 1:
                return page
            records, next_cursor = db.execute(
                "SELECT records, next_cursor FROM export_pages "
                "WHERE run_id = ? AND page_index = ?",
                (run_id, page_index),
            ).fetchone()
            return ExportPage(json.loads(records), next_cursor)

    def discard_run(self, run_id: str) -> None:
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM export_pages WHERE run_id = ?", (run_id,))
