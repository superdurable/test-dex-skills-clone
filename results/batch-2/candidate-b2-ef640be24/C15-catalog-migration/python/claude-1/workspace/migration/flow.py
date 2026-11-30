from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Context, Channel, Flow, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepOptions, Wait, StepMovement, StartFlowOptions,
    dead_end, force_fail, go_to, go_to_many, graceful_complete,
)

from external import CatalogRecord, fetch_export_page, write_record_to_new_catalog


@dataclass(frozen=True)
class MigrationRequest:
    migration_number: int
    branch: str


@dataclass(frozen=True)
class ReadCursor:
    branch: str
    cursor: int = 0
    records_read: int = 0  # records read before this page


@dataclass(frozen=True)
class WriterState:
    branch: str
    migration_number: int


@dataclass(frozen=True)
class PageMessage:
    """One export page, in export order. Carries the page's first-record offset."""
    records: list[CatalogRecord]
    is_last: bool
    records_read_total: int  # cumulative, including this page


@dataclass(frozen=True)
class MigrationReport:
    migration_number: int
    records_read: int
    records_written: int


RECORDS_READ = Attribute("records-read", int)
RECORDS_WRITTEN = Attribute("records-written", int)
PAGES = Channel("export-pages", PageMessage)  # FIFO: preserves export order


# dex:group group-id:finish group-label:"Failure"
# dex:explanation text:"Fail the migration after the read step exhausted its retries."
class FailRead(Step[ReadCursor]):
    def execute(self, context: Context, input: ReadCursor) -> StepDecision:
        failure = context.recovery_error
        return force_fail(failure.detail if failure else "migration failed")


# dex:group group-id:finish group-label:"Failure"
# dex:explanation text:"Fail the migration after the write step exhausted its retries."
class FailWrite(Step[WriterState]):
    def execute(self, context: Context, input: WriterState) -> StepDecision:
        failure = context.recovery_error
        return force_fail(failure.detail if failure else "migration failed")


# dex:group group-id:migrate group-label:"Migrate"
# dex:explanation text:"Start reading and writing in parallel."
class StartMigration(Step[MigrationRequest]):
    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        RECORDS_READ.set(context, 0)
        RECORDS_WRITTEN.set(context, 0)
        return go_to_many(
            StepMovement.of(ReadExportPage, ReadCursor(input.branch)),
            StepMovement.of(WriteExportPage, WriterState(input.branch, input.migration_number)),
        )


# dex:group group-id:migrate group-label:"Migrate"
# dex:explanation text:"Fetch one export page, queue it for the writer, and loop to the next page."
class ReadExportPage(Step[ReadCursor]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=3),  # a fetch may take up to a minute
            execute_retry=RetryPolicy(maximum_attempts=5),
        ).on_execute_failure_proceed_to(FailRead)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ReadCursor
    ) -> StepDecision:
        # Read-only fetch: safe to retry. Publish + counter + next cursor commit atomically.
        page = fetch_export_page(input.branch, input.cursor)
        total = input.records_read + len(page.records)
        is_last = page.next_cursor is None
        PAGES.publish(context, PageMessage(page.records, is_last, total))
        RECORDS_READ.set(context, total)
        if is_last:
            return dead_end()
        return go_to(ReadExportPage, ReadCursor(input.branch, page.next_cursor, total))


# dex:group group-id:migrate group-label:"Migrate"
# dex:explanation text:"Write the next queued page to the new catalog in order, then finish after the last page."
class WriteExportPage(Step[WriterState]):
    def wait_for(self, context: Context, input: WriterState) -> Wait:
        return Wait.until(PAGES.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=30),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=5),
        ).on_execute_failure_proceed_to(FailWrite)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: WriterState
    ) -> StepDecision:
        page = PAGES.results(context)[0]
        # A retry rewrites the page from the start; the new catalog ignores repeats
        # of a record number, so this is safe and keeps order.
        for record in page.records:
            write_record_to_new_catalog(input.branch, record)
            await context.heartbeat(record.record_number)
        written = RECORDS_WRITTEN.get(context) + len(page.records)
        RECORDS_WRITTEN.set(context, written)
        if not page.is_last:
            return go_to(WriteExportPage, input)
        if written != page.records_read_total:
            return force_fail(f"read {page.records_read_total} but wrote {written}")
        return graceful_complete(MigrationReport(input.migration_number, page.records_read_total, written))


class CatalogMigrationFlow(Flow[MigrationRequest]):
    def __init__(self) -> None:
        self.start_migration = StartMigration()
        self.read_export_page = ReadExportPage()
        self.write_export_page = WriteExportPage()
        self.fail_read = FailRead()
        self.fail_write = FailWrite()

    def get_steps(self) -> StepList[MigrationRequest]:
        return StepList.start_step(self.start_migration).other_steps(
            self.read_export_page, self.write_export_page, self.fail_read, self.fail_write
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(RECORDS_READ, RECORDS_WRITTEN, PAGES)
