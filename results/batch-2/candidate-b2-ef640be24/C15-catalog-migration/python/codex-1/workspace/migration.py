"""One durable, ordered catalog migration per migration number."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
                 Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
                 dead_end, force_fail, go_to, go_to_many, graceful_complete)

PAGE_SIZE = 500
MAX_RECORDS = 2_000_000

@dataclass(frozen=True)
class MigrationRequest:
    migration_number: str
    branch: str

@dataclass(frozen=True)
class Record:
    number: int
    title: str

@dataclass(frozen=True)
class Page:
    records: list[Record]
    last: bool

@dataclass(frozen=True)
class ReadPage:
    request: MigrationRequest
    page_number: int

@dataclass(frozen=True)
class WritePage:
    request: MigrationRequest
    page: Page
    offset: int

@dataclass(frozen=True)
class Counts:
    read: int
    written: int

# The stubs have deterministic results. A real export must give a stable,
# repeatable ordered snapshot for the same branch and page number.
async def fetch_page(branch: str, page_number: int) -> Page:
    if page_number == 0:
        return Page([Record(i, f'Book {i}') for i in range(1, 501)], False)
    if page_number == 1:
        return Page([Record(i, f'Book {i}') for i in range(501, 504)], True)
    return Page([], True)

async def write_record(branch: str, migration_number: str, record: Record) -> None:
    # The real destination must deduplicate by record number within the migration.
    return None

READ = Attribute('records-read', int)
WRITTEN = Attribute('records-written', int)
PAGES = Channel('export-pages', Page)

# dex:group group-id:migration group-label:"Migration"
# dex:explanation text:"Start the reader and ordered writer together."
class StartMigration(Step[MigrationRequest]):
    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        if not input.migration_number.strip() or not input.branch.strip():
            return force_fail('Migration number and branch are required')
        READ.set(context, 0)
        WRITTEN.set(context, 0)
        return go_to_many(StepMovement.of(FetchPage, ReadPage(input, 0)),
                          StepMovement.of(AwaitPage, input))

# dex:group group-id:read group-label:"Read export"
# dex:explanation text:"Fetch and durably queue each page in export order."
class FetchPage(Step[ReadPage]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=90))

    async def execute(self, context: AsyncContext, input: ReadPage) -> StepDecision:  # type: ignore[override]
        page = await asyncio.wait_for(fetch_page(input.request.branch, input.page_number), 70)
        count = READ.get(context) or 0
        if len(page.records) > PAGE_SIZE or count + len(page.records) > MAX_RECORDS:
            return force_fail('Export exceeds page or migration size limit')
        if not page.last and len(page.records) != PAGE_SIZE:
            return force_fail('A non-final page must contain 500 records')
        READ.set(context, count + len(page.records))
        PAGES.publish(context, page)
        if page.last:
            return dead_end()
        return go_to(FetchPage, ReadPage(input.request, input.page_number + 1))

# dex:group group-id:write group-label:"Write catalog"
# dex:explanation text:"Take the next page from the durable FIFO."
class AwaitPage(Step[MigrationRequest]):
    def wait_for(self, context: Context, input: MigrationRequest) -> Wait:
        return Wait.until(PAGES.for_one())

    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        page = PAGES.results(context)[0]
        if not page.records:
            if page.last:
                return graceful_complete(Counts(READ.get(context) or 0, WRITTEN.get(context) or 0))
            return force_fail('Unexpected empty page')
        return go_to(WriteRecord, WritePage(input, page, 0))

# dex:group group-id:write group-label:"Write catalog"
# dex:explanation text:"Write one record and checkpoint before the next."
class WriteRecord(Step[WritePage]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=40))

    async def execute(self, context: AsyncContext, input: WritePage) -> StepDecision:  # type: ignore[override]
        record = input.page.records[input.offset]
        await asyncio.wait_for(write_record(input.request.branch, input.request.migration_number, record), 30)
        WRITTEN.set(context, (WRITTEN.get(context) or 0) + 1)
        next_offset = input.offset + 1
        if next_offset < len(input.page.records):
            return go_to(WriteRecord, WritePage(input.request, input.page, next_offset))
        if input.page.last:
            return graceful_complete(Counts(READ.get(context) or 0, (WRITTEN.get(context) or 0)))
        return go_to(AwaitPage, input.request)

class CatalogMigration(Flow[MigrationRequest]):
    def __init__(self) -> None:
        self.start = StartMigration()
        self.fetch = FetchPage()
        self.await_page = AwaitPage()
        self.write = WriteRecord()

    def get_steps(self) -> StepList[MigrationRequest]:
        return StepList.start_step(self.start).other_steps(self.fetch, self.await_page, self.write)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(READ, WRITTEN, PAGES)
