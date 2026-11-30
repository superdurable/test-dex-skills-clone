"""HTTP access to the provided catalogs and durable storage of fetched pages."""

import json
import sqlite3
from contextlib import closing
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.parse import quote

import httpx


@dataclass(frozen=True)
class Record:
    record_number: int
    title: str
    refers_to_record_number: int | None = None

    def __post_init__(self) -> None:
        reference = self.refers_to_record_number
        if (
            type(self.record_number) is not int
            or not isinstance(self.title, str)
            or (reference is not None and type(reference) is not int)
        ):
            raise ValueError("Export record fields have invalid types")


@dataclass(frozen=True)
class ExportPage:
    records: list[Record]
    next_cursor: str | None


class CatalogRejected(Exception):
    """The provider returned a permanent rejection or an invalid response."""


def response_json(response: httpx.Response) -> dict[str, object]:
    if 400 <= response.status_code < 500 and response.status_code not in (408, 429):
        raise CatalogRejected(
            f"{response.request.method} {response.request.url.path} returned "
            f"HTTP {response.status_code}"
        )
    response.raise_for_status()
    try:
        payload = response.json()
    except ValueError as error:
        raise CatalogRejected("Catalog returned invalid JSON") from error
    if not isinstance(payload, dict):
        raise CatalogRejected("Catalog response must be a JSON object")
    return payload


class CatalogServices:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    async def fetch_page(self, branch_id: str, cursor: str | None) -> ExportPage:
        branch = quote(branch_id, safe="")
        response = await self.http.get(
            f"/old-catalog/branches/{branch}/export",
            params={} if cursor is None else {"cursor": cursor},
            timeout=75,
        )
        body = response_json(response)
        records = body.get("records")
        next_cursor = body.get("next_cursor")
        if (
            body.get("branch_id") != branch_id
            or not isinstance(records, list)
            or len(records) > 500
            or "next_cursor" not in body
            or (next_cursor is not None and (
                not isinstance(next_cursor, str) or next_cursor == cursor or not records
            ))
        ):
            raise CatalogRejected("Old catalog returned an invalid export page")
        try:
            return ExportPage(
                [
                    Record(
                        record_number=record["record_number"],
                        title=record["title"],
                        refers_to_record_number=record.get("refers_to_record_number"),
                    )
                    for record in records
                ],
                next_cursor,
            )
        except (TypeError, ValueError, KeyError, AttributeError) as error:
            raise CatalogRejected("Old catalog returned an invalid export record") from error

    async def write_record(self, branch_id: str, record: Record) -> None:
        response = await self.http.post(
            "/new-catalog/records",
            json={**asdict(record), "branch_id": branch_id},
            timeout=5,
        )
        body = response_json(response)
        if (
            type(body.get("record_number")) is not int
            or body["record_number"] != record.record_number
            or not isinstance(body.get("catalog_id"), str)
        ):
            raise CatalogRejected("New catalog returned an invalid write acknowledgment")


class PageSpool:
    """Keep one canonical payload per export position, including its next cursor."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute("PRAGMA journal_mode=WAL").fetchone()
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS export_pages (
                    run_id TEXT NOT NULL,
                    page_number INTEGER NOT NULL,
                    next_cursor TEXT,
                    records TEXT NOT NULL,
                    PRIMARY KEY (run_id, page_number)
                )
                """
            )

    def get(self, run_id: str, page_number: int) -> ExportPage | None:
        with closing(sqlite3.connect(self.path)) as connection:
            row = self._select(connection, run_id, page_number)
        return None if row is None else self._decode(row)

    def save(self, run_id: str, page_number: int, page: ExportPage) -> ExportPage:
        payload = json.dumps([asdict(record) for record in page.records])
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute("PRAGMA synchronous=FULL")
            inserted = connection.execute(
                """
                INSERT INTO export_pages (run_id, page_number, next_cursor, records)
                VALUES (?, ?, ?, ?)
                ON CONFLICT (run_id, page_number) DO NOTHING
                """,
                (run_id, page_number, page.next_cursor, payload),
            )
            if inserted.rowcount == 1:
                return page
            row = self._select(connection, run_id, page_number)
            assert row is not None
            return self._decode(row)

    @staticmethod
    def _select(
        connection: sqlite3.Connection, run_id: str, page_number: int
    ) -> tuple[str | None, str] | None:
        return connection.execute(
            "SELECT next_cursor, records FROM export_pages WHERE run_id = ? AND page_number = ?",
            (run_id, page_number),
        ).fetchone()

    @staticmethod
    def _decode(row: tuple[str | None, str]) -> ExportPage:
        next_cursor, records = row
        return ExportPage([Record(**record) for record in json.loads(records)], next_cursor)
