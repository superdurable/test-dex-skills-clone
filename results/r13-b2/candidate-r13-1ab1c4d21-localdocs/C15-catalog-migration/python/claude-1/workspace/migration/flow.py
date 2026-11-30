"""CatalogMigrationFlow: reads export pages and writes records in order, concurrently.

Reader Step and Writer Steps run in parallel inside one Flow. Pages travel through the
PAGES Channel (FIFO, so write order == export order). CREDITS is back pressure: the
reader needs one credit per page and the writer returns it after a page is fully
written, so buffered state stays bounded (MAX_BUFFERED_PAGES pages).
"""
from collections.abc import Generator
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepMovement, StepOptions, Wait, dead_end,
    go_to, go_to_many, graceful_complete, heartbeat, StepOutput,
)

from . import catalog

MAX_BUFFERED_PAGES = 20
WRITE_CHUNK = 100  # records per commit; bounds progress lag and retry rework


@dataclass(frozen=True)
class MigrationRequest:
    migration_number: str
    branch_id: str


@dataclass(frozen=True)
class Record:
    record_number: int
    title: str
    refers_to_record_number: int | None = None


@dataclass(frozen=True)
class Page:
    first_index: int  # number of records before this page in export order
    records: list[Record]
    last: bool


@dataclass(frozen=True)
class ReadInput:
    cursor: str | None
    first_index: int


@dataclass(frozen=True)
class ChunkInput:
    page: Page
    offset: int


@dataclass(frozen=True)
class MigrationResult:
    records_read: int
    records_written: int


BRANCH = Attribute("branch-id", str)
STATUS = Attribute("status", str)  # running | completed
RECORDS_READ = Attribute("records-read", int)
RECORDS_WRITTEN = Attribute("records-written", int)
PAGES = Channel("pages", Page)
CREDITS = Channel("page-credits", bool)

_LONG = timedelta(minutes=10)


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Grant the reader its page credits and start reading and writing in parallel."
class StartMigration(Step[MigrationRequest]):
    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        BRANCH.set(context, input.branch_id)
        STATUS.set(context, "running")
        RECORDS_READ.set(context, 0)
        RECORDS_WRITTEN.set(context, 0)
        for _ in range(MAX_BUFFERED_PAGES):
            CREDITS.publish(context, True)
        return go_to_many(
            StepMovement.of(ReadPage, ReadInput(None, 0)),
            StepMovement.of(AwaitPage, None),
        )


# dex:group group-id:read group-label:"Read old catalog"
# dex:explanation text:"Fetch the next export page (when buffer space is free) and queue it for writing."
class ReadPage(Step[ReadInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=_LONG,
            heartbeat_timeout=_LONG,
            execute_retry=RetryPolicy(total_duration=timedelta(hours=24)),
        )

    def wait_for(self, context: Context, input: ReadInput) -> Wait:
        return Wait.until(CREDITS.for_one())

    def execute(self, context: Context, input: ReadInput) -> StepDecision:
        branch = BRANCH.get(context)
        body = catalog.fetch_page(branch, input.cursor)  # read-only, safe to repeat
        records = [
            Record(r["record_number"], r["title"], r.get("refers_to_record_number"))
            for r in body["records"]
        ]
        next_cursor = body.get("next_cursor")
        last = next_cursor is None
        total = input.first_index + len(records)
        PAGES.publish(context, Page(input.first_index, records, last))
        RECORDS_READ.set(context, total)
        if last:
            return dead_end()
        return go_to(ReadPage, ReadInput(next_cursor, total))


# dex:group group-id:write group-label:"Write new catalog"
# dex:explanation text:"Take the next page in export order."
class AwaitPage(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(PAGES.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(WriteChunk, ChunkInput(PAGES.results(context)[0], 0))


# dex:group group-id:write group-label:"Write new catalog"
# dex:explanation text:"Write the next records of the page one by one, in order, then record progress."
class WriteChunk(Step[ChunkInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=_LONG,
            heartbeat_timeout=_LONG,
            execute_retry=RetryPolicy(total_duration=timedelta(hours=24)),
        )

    def execute(
        self, context: Context, input: ChunkInput
    ) -> Generator[StepOutput, None, StepDecision]:
        page = input.page
        branch = BRANCH.get(context)
        end = min(input.offset + WRITE_CHUNK, len(page.records))
        for rec in page.records[input.offset:end]:
            # record_number is the reference; repeats are ignored by the new catalog
            catalog.write_record(branch, rec.record_number, rec.title, rec.refers_to_record_number)
            yield heartbeat(rec.record_number)
        written = page.first_index + end
        RECORDS_WRITTEN.set(context, written)  # absolute value: safe to repeat
        if end < len(page.records):
            return go_to(WriteChunk, ChunkInput(page, end))
        if page.last:
            STATUS.set(context, "completed")
            return graceful_complete(MigrationResult(RECORDS_READ.get(context), written))
        CREDITS.publish(context, True)
        return go_to(AwaitPage, None)


class CatalogMigrationFlow(Flow[MigrationRequest]):
    def __init__(self) -> None:
        self.start = StartMigration()
        self.read_page = ReadPage()
        self.await_page = AwaitPage()
        self.write_chunk = WriteChunk()

    def get_steps(self) -> StepList[MigrationRequest]:
        return StepList.start_step(self.start).other_steps(
            self.read_page, self.await_page, self.write_chunk
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            BRANCH, STATUS, RECORDS_READ, RECORDS_WRITTEN, PAGES, CREDITS
        )
