"""Catalog migration Flows.

CatalogMigrationFlow (one per migration number) runs two parallel loops:
  * ReadExportPage  - fetches export pages as fast as the old system answers.
  * WriteRecords    - writes the records to the new catalog strictly in export
                      order, in small chunks, while reading continues.
Each page read is parked in its own small PageBufferFlow so the buffer of
unwritten records (up to ~2M records when writing is slower than reading) is not
bounded by the 64 MiB state budget of a single run.
"""
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Channel, Client, Context, Flow, FlowStatus, FlowNotActiveOrNotFoundError,
    FlowClosingError, FlowNotFoundError, FlowAlreadyStartedError, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, StartFlowOptions,
    StopFlowOptions, Timer, Wait, dead_end, go_to, go_to_many, graceful_complete,
)

from . import services
from .services import CatalogRecord

WRITE_CHUNK = 50  # records per committed write Step: bounds repeated work and sets progress granularity
IDLE_POLL = timedelta(seconds=30)  # safety net; page signals normally wake the writer at once
LONG_RETRY = RetryPolicy(total_duration=timedelta(days=14))


@dataclass(frozen=True)
class MigrationRequest:
    migration_number: str
    branch_id: str


@dataclass(frozen=True)
class MigrationResult:
    migration_number: str
    records_read: int
    records_written: int


@dataclass(frozen=True)
class PageBufferRequest:
    migration_number: str
    page_number: int


def page_flow_id(migration_number: str, page_number: int) -> str:
    return f"migration-{migration_number}-page-{page_number}"


def migration_flow_id(migration_number: str) -> str:
    return f"migration-{migration_number}"


class Deps:
    """Late-bound client (the Client needs the Registry, which needs the Flows)."""
    client: Client | None = None
    page_flow: "PageBufferFlow | None" = None


deps = Deps()

# ---------------------------------------------------------------- page buffer

PAGE_RECORDS = Attribute("page-records", list[CatalogRecord])
PAGE_RELEASE = Channel("release", type(None))


class HoldPage(Step[PageBufferRequest]):
    """Keeps the page until the writer has written it and stops this Flow."""

    def wait_for(self, context: Context, input: PageBufferRequest) -> Wait:
        return Wait.until(PAGE_RELEASE.for_one())

    def execute(self, context: Context, input: PageBufferRequest) -> StepDecision:
        return graceful_complete(input.page_number)


class PageBufferFlow(Flow[PageBufferRequest]):
    def __init__(self) -> None:
        self.hold = HoldPage()

    def get_steps(self) -> StepList[PageBufferRequest]:
        return StepList.start_step(self.hold)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(PAGE_RECORDS, PAGE_RELEASE)


# ------------------------------------------------------------------ migration

CURSOR = Attribute("next-cursor", str)
PAGES_READ = Attribute("pages-read", int)
RECORDS_READ = Attribute("records-read", int)
READING_DONE = Attribute("reading-done", bool)
PAGES_WRITTEN = Attribute("pages-written", int)
OFFSET_IN_PAGE = Attribute("offset-in-page", int)
RECORDS_WRITTEN = Attribute("records-written", int)
PAGE_READY = Channel("page-ready", int)


class ReadExportPage(Step[MigrationRequest]):
    # dex:group group-id:read group-label:"Read old catalog"
    # dex:explanation text:"Fetch the next export page, park it, and record progress."
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=10),
            execute_retry=LONG_RETRY,
        )

    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        cursor = CURSOR.get(context) or None
        page_number = PAGES_READ.get(context)
        page = services.fetch_export_page(input.branch_id, cursor)
        assert deps.client is not None and deps.page_flow is not None
        # Stable ID and request ID: a retried read parks the same page only once.
        child_id = page_flow_id(input.migration_number, page_number)
        try:
            deps.client.start_flow(
                deps.page_flow,
                child_id,
                PageBufferRequest(input.migration_number, page_number),
                StartFlowOptions(
                    request_id=child_id,
                    ignore_already_started=True,
                ).with_attribute(PAGE_RECORDS, page.records),
            )
        except FlowAlreadyStartedError:
            pass
        RECORDS_READ.set(context, RECORDS_READ.get(context) + len(page.records))
        PAGES_READ.set(context, page_number + 1)
        PAGE_READY.publish(context, page_number)
        if page.next_cursor is None:
            READING_DONE.set(context, True)
            return dead_end()
        CURSOR.set(context, page.next_cursor)
        return go_to(self, input)


class WriteRecords(Step[MigrationRequest]):
    # dex:group group-id:write group-label:"Write new catalog"
    # dex:explanation text:"Write the next chunk of records in export order."
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=15),
            heartbeat_timeout=timedelta(minutes=15),
            execute_retry=LONG_RETRY,
        )

    def wait_for(self, context: Context, input: MigrationRequest) -> Wait:
        available = PAGES_WRITTEN.get(context) < PAGES_READ.get(context)
        if available or READING_DONE.get(context):
            # drain pending signals so the Channel never fills up while writing
            return Wait.until(PAGE_READY.at_most(1000))
        return Wait.any_of(PAGE_READY.at_least(1), Timer.by_duration(IDLE_POLL))

    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        assert deps.client is not None
        written_pages = PAGES_WRITTEN.get(context)
        read_pages = PAGES_READ.get(context)
        offset = OFFSET_IN_PAGE.get(context)
        # Release the buffer of the previous, fully written page (repeatable).
        if offset == 0 and written_pages > 0:
            _release_page(input.migration_number, written_pages - 1)
        if written_pages >= read_pages:
            if READING_DONE.get(context):
                return graceful_complete(
                    MigrationResult(
                        input.migration_number,
                        RECORDS_READ.get(context),
                        RECORDS_WRITTEN.get(context),
                    )
                )
            return go_to(self, input)  # nothing to write yet: wait for the next page
        values = deps.client.get_attributes(
            page_flow_id(input.migration_number, written_pages), PAGE_RECORDS
        )
        records = values.get(PAGE_RECORDS) or []
        chunk = records[offset : offset + WRITE_CHUNK]
        for record in chunk:  # strictly sequential, in export order
            services.write_record(input.branch_id, record)
        offset += len(chunk)
        RECORDS_WRITTEN.set(context, RECORDS_WRITTEN.get(context) + len(chunk))
        if offset >= len(records):
            PAGES_WRITTEN.set(context, written_pages + 1)
            offset = 0
        OFFSET_IN_PAGE.set(context, offset)
        return go_to(self, input)


def _release_page(migration_number: str, page_number: int) -> None:
    assert deps.client is not None
    try:
        deps.client.stop_flow(page_flow_id(migration_number, page_number), StopFlowOptions())
    except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
        pass


class StartMigration(Step[MigrationRequest]):
    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        return go_to_many(
            StepMovement.of(ReadExportPage, input),
            StepMovement.of(WriteRecords, input),
        )


class CatalogMigrationFlow(Flow[MigrationRequest]):
    def __init__(self) -> None:
        self.start = StartMigration()
        self.read = ReadExportPage()
        self.write = WriteRecords()

    def get_steps(self) -> StepList[MigrationRequest]:
        return StepList.start_step(self.start).other_steps(self.read, self.write)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            CURSOR, PAGES_READ, RECORDS_READ, READING_DONE,
            PAGES_WRITTEN, OFFSET_IN_PAGE, RECORDS_WRITTEN, PAGE_READY,
        )
