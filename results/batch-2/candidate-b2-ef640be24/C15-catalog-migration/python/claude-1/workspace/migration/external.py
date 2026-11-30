"""Stand-ins for the old catalog export and the new catalog write API.

Both return fixed results; no real service is called.
"""
from dataclasses import dataclass

PAGE_SIZE = 500
FIXED_TOTAL_RECORDS = 1_250  # fixed fake branch size: 3 pages (500, 500, 250)


@dataclass(frozen=True)
class CatalogRecord:
    record_number: int
    title: str


@dataclass(frozen=True)
class ExportPage:
    records: list[CatalogRecord]
    next_cursor: int | None  # None: this was the last page


def fetch_export_page(branch: str, cursor: int) -> ExportPage:
    """Old system export: one page of up to 500 records (real one takes up to a minute)."""
    end = min(cursor + PAGE_SIZE, FIXED_TOTAL_RECORDS)
    records = [CatalogRecord(n, f"{branch} record {n}") for n in range(cursor, end)]
    return ExportPage(records, end if end < FIXED_TOTAL_RECORDS else None)


WRITTEN_LOG: list[int] = []  # only meaningful in-process; for demo


def write_record_to_new_catalog(branch: str, record: CatalogRecord) -> None:
    """New catalog: one record per call; record_number is the idempotency reference."""
    WRITTEN_LOG.append(record.record_number)
