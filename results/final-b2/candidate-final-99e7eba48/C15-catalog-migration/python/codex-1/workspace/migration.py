"""Durable, ordered catalog migration; external calls are fixed-result stubs."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
                 RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions,
                 Wait, dead_end, go_to, go_to_many, graceful_complete)

PAGE_SIZE = 500
MAX_RECORDS = 2_000_000

@dataclass(frozen=True)
class Migration:
    migration_number: str
    branch: str

@dataclass(frozen=True)
class ReadPage:
    migration: Migration
    page: int
    read: int

@dataclass(frozen=True)
class Page:
    records: list[str]
    first_number: int
    last: bool = False

@dataclass(frozen=True)
class Result:
    migration_number: str
    branch: str
    read: int
    written: int

READ = Attribute('records-read', int)
WRITTEN = Attribute('records-written', int)
IDENTITY = Attribute('migration', Migration)
PAGES = Channel('export-pages', Page)

async def export_page(branch: str, page: int) -> list[str]:
    """Fixed snapshot: 1,201 records, ordered, with page numbers starting at zero."""
    start = page * PAGE_SIZE
    return [f'{branch}-record-{n}' for n in range(start + 1, min(start + PAGE_SIZE, 1201) + 1)]

async def write_record(migration_number: str, record_number: int, record: str) -> None:
    """Fixed successful response; real catalog must deduplicate this identity."""
    return None

# dex:group group-id:migration group-label:"Migration"
# dex:explanation text:"Start independent export and ordered import work."
class BeginMigration(Step[Migration]):
    def execute(self, context: Context, input: Migration) -> StepDecision:
        if not input.migration_number or not input.branch:
            raise ValueError('migration number and branch are required')
        IDENTITY.set(context, input)
        READ.set(context, 0)
        WRITTEN.set(context, 0)
        return go_to_many(StepMovement.of(FetchPage, ReadPage(input, 0, 0)),
                          StepMovement.of(WritePage, input))

# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Fetch and enqueue one ordered page without waiting for the import."
class FetchPage(Step[ReadPage]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=70),
                           heartbeat_timeout=timedelta(seconds=70),
                           execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=7)))

    async def execute(self, context: AsyncContext, input: ReadPage) -> StepDecision:
        records = await asyncio.wait_for(export_page(input.migration.branch, input.page), timeout=65)
        if len(records) > PAGE_SIZE or input.read + len(records) > MAX_RECORDS:
            raise ValueError('export exceeds the stated page or migration limit')
        total = input.read + len(records)
        READ.set(context, total)
        last = len(records) < PAGE_SIZE
        PAGES.publish(context, Page(records, input.read + 1, last))
        if last:
            return dead_end()
        return go_to(FetchPage, ReadPage(input.migration, input.page + 1, total))

# dex:group group-id:import group-label:"Import"
# dex:explanation text:"Write each queued page sequentially and finish after the last page."
class WritePage(Step[Migration]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(hours=9),
                           heartbeat_timeout=timedelta(seconds=90),
                           execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(hours=46)))

    def wait_for(self, context: Context, input: Migration) -> Wait:
        return Wait.until(PAGES.for_one())

    async def execute(self, context: AsyncContext, input: Migration) -> StepDecision:
        page = PAGES.results(context)[0]
        completed = context.get_last_heartbeat_value(int) or 0
        for index in range(completed, len(page.records)):
            await asyncio.wait_for(write_record(input.migration_number, page.first_number + index, page.records[index]), timeout=60)
            await context.heartbeat(index + 1)
        written = page.first_number - 1 + len(page.records)
        WRITTEN.set(context, written)
        if page.last:
            return graceful_complete(Result(input.migration_number, input.branch, READ.get(context), written))
        return go_to(WritePage, input)

class CatalogMigration(Flow[Migration]):
    def __init__(self) -> None:
        self.begin = BeginMigration()
        self.fetch = FetchPage()
        self.write = WritePage()

    def get_steps(self) -> StepList[Migration]:
        return StepList.start_step(self.begin).other_steps(self.fetch, self.write)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(READ, WRITTEN, IDENTITY, PAGES)
