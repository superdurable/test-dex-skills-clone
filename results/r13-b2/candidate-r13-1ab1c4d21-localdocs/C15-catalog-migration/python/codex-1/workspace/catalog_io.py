"""HTTP adapters and durable staging for export pages."""

from contextlib import closing
from dataclasses import dataclass
import json
from pathlib import Path
import sqlite3
from urllib.parse import quote

import httpx


class CatalogRejected(Exception):
    """The catalog rejected a request or returned an invalid response."""


@dataclass(frozen=True)
class ExportPage:
    next_cursor: str | None
    records: list[dict]


@dataclass(frozen=True)
class StagedPage:
    next_cursor: str | None
    count: int


async def request_json(client: httpx.AsyncClient, method: str, path: str, **kwargs):
    response = await client.request(method, path, **kwargs)
    status = response.status_code
    if 400 <= status < 500 and status not in {408, 425, 429}:
        raise CatalogRejected(f"{method} {path} returned HTTP {status}")
    response.raise_for_status()
    try:
        result = response.json()
    except ValueError as error:
        raise CatalogRejected(f"{method} {path} returned invalid JSON") from error
    if not isinstance(result, dict):
        raise CatalogRejected(f"{method} {path} returned an invalid JSON response")
    return result


class CatalogServices:
    def __init__(self, client: httpx.AsyncClient):
        self.client = client

    async def fetch_page(self, branch_id: str, cursor: str | None) -> ExportPage:
        page = await request_json(
            self.client,
            "GET",
            f"/old-catalog/branches/{quote(branch_id, safe='')}/export",
            params={} if cursor is None else {"cursor": cursor},
            timeout=httpx.Timeout(70, connect=10),
        )
        records = page.get("records")
        next_cursor = page.get("next_cursor")
        if (
            page.get("branch_id") != branch_id
            or "next_cursor" not in page
            or (next_cursor is not None and not isinstance(next_cursor, str))
            or not isinstance(records, list)
            or len(records) > 500
        ):
            raise CatalogRejected("Invalid export page")
        for record in records:
            if (
                not isinstance(record, dict)
                or type(record.get("record_number")) is not int
                or not isinstance(record.get("title"), str)
                or (
                    record.get("refers_to_record_number") is not None
                    and type(record["refers_to_record_number"]) is not int
                )
            ):
                raise CatalogRejected("Invalid record in export page")
        return ExportPage(next_cursor, records)

    async def write_record(self, branch_id: str, record: dict) -> None:
        result = await request_json(
            self.client,
            "POST",
            "/new-catalog/records",
            json={
                "branch_id": branch_id,
                "record_number": record["record_number"],
                "title": record["title"],
                "refers_to_record_number": record.get("refers_to_record_number"),
            },
            timeout=httpx.Timeout(5),
        )
        if result.get("record_number") != record["record_number"]:
            raise CatalogRejected("New catalog acknowledged a different record number")


class ExportSpool:
    def __init__(self, path: Path):
        self.path = path

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as db, db:
            db.execute("PRAGMA journal_mode = WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS pages (
                    run_id TEXT NOT NULL,
                    page_number INTEGER NOT NULL,
                    next_cursor TEXT,
                    record_count INTEGER NOT NULL,
                    PRIMARY KEY (run_id, page_number)
                ) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS records (
                    run_id TEXT NOT NULL,
                    position INTEGER NOT NULL,
                    payload TEXT NOT NULL,
                    PRIMARY KEY (run_id, position)
                ) WITHOUT ROWID;
            """)

    def connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=10)
        db.execute("PRAGMA synchronous = FULL")
        return db

    @staticmethod
    def select_page(
        db: sqlite3.Connection, run_id: str, page_number: int
    ) -> StagedPage | None:
        row = db.execute(
            "SELECT next_cursor, record_count FROM pages WHERE run_id = ? AND page_number = ?",
            (run_id, page_number),
        ).fetchone()
        return None if row is None else StagedPage(*row)

    def find_page(self, run_id: str, page_number: int) -> StagedPage | None:
        with closing(self.connect()) as db:
            return self.select_page(db, run_id, page_number)

    def stage_page(
        self, run_id: str, page_number: int, start: int, page: ExportPage
    ) -> StagedPage:
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            staged = self.select_page(db, run_id, page_number)
            if staged is not None:
                return staged
            db.executemany(
                "INSERT INTO records VALUES (?, ?, ?)",
                (
                    (run_id, position, json.dumps(record, ensure_ascii=False))
                    for position, record in enumerate(page.records, start=start)
                ),
            )
            result = StagedPage(page.next_cursor, len(page.records))
            db.execute(
                "INSERT INTO pages VALUES (?, ?, ?, ?)",
                (run_id, page_number, result.next_cursor, result.count),
            )
            return result

    def read_records(self, run_id: str, start: int, end: int) -> list[dict]:
        with closing(self.connect()) as db:
            rows = db.execute(
                """
                SELECT payload FROM records
                WHERE run_id = ? AND position >= ? AND position < ?
                ORDER BY position
                """,
                (run_id, start, end),
            ).fetchall()
        if len(rows) != end - start:
            raise RuntimeError("Export spool is missing committed records")
        return [json.loads(payload) for (payload,) in rows]
