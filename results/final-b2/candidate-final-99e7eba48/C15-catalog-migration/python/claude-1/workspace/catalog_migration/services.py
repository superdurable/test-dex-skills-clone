"""Fixed-result stand-ins for the two external services.

They return fixed results and call nothing real. Replace them with real
adapters that satisfy the same two protocols.
"""

from dataclasses import dataclass
from typing import Protocol

PAGE_SIZE = 500
FIXED_BRANCH_RECORD_COUNT = 1_250  # fixed stub export: 3 pages (500, 500, 250)


@dataclass(frozen=True)
class CatalogRecord:
    number: int  # 1-based position in the export; the write reference
    title: str


@dataclass(frozen=True)
class ExportPage:
    records: list[CatalogRecord]
    is_last: bool


class OldCatalogExport(Protocol):
    async def fetch_export_page(self, branch_id: str, page_number: int) -> ExportPage: ...


class NewCatalog(Protocol):
    async def write_record(self, reference: str, record: CatalogRecord) -> None: ...


class FixedOldCatalogExport:
    async def fetch_export_page(self, branch_id: str, page_number: int) -> ExportPage:
        first = page_number * PAGE_SIZE + 1
        last = min(first + PAGE_SIZE - 1, FIXED_BRANCH_RECORD_COUNT)
        records = [CatalogRecord(n, f"{branch_id} title {n}") for n in range(first, last + 1)]
        return ExportPage(records, last >= FIXED_BRANCH_RECORD_COUNT)


class FixedNewCatalog:
    async def write_record(self, reference: str, record: CatalogRecord) -> None:
        return None  # a real catalog ignores a repeated write of the same reference
