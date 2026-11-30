"""Durable Dex Flow for a single branch catalog migration."""

import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    dead_end,
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
)

from catalog_io import CatalogRejected, CatalogServices, ExportSpool


@dataclass(frozen=True)
class MigrationRequest:
    migration_number: str
    branch_id: str


@dataclass(frozen=True)
class ExportProgress:
    records_read: int = 0
    next_page: int = 0
    cursor: str | None = None
    finished: bool = False


@dataclass(frozen=True)
class MigrationResult:
    records_read: int
    records_written: int


EXPORT = Attribute("export-progress", ExportProgress)
WRITTEN = Attribute("records-written", int)
WRITE_BATCH_SIZE = 10


# dex:group group-id:start group-label:"Start migration"
# dex:explanation text:"Start reading the export and writing to the new catalog concurrently."
class StartMigration(Step[MigrationRequest]):
    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        return go_to_many(
            StepMovement.of(ReadExportPage, input),
            StepMovement.of(WriteRecords, input),
        )


# dex:group group-id:export group-label:"Read export"
# dex:explanation text:"Fetch and stage the next export page in cursor order."
class ReadExportPage(Step[MigrationRequest]):
    def __init__(self, catalog: CatalogServices, spool: ExportSpool):
        self.catalog = catalog
        self.spool = spool

    def get_step_options(self) -> StepOptions:
        timeout = timedelta(seconds=90)
        return StepOptions(execute_method_timeout=timeout, heartbeat_timeout=timeout)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: MigrationRequest
    ) -> StepDecision:
        progress = EXPORT.get(context) or ExportProgress()
        page = await asyncio.to_thread(self.spool.find_page, context.run_id, progress.next_page)
        if page is None:
            try:
                fetched = await self.catalog.fetch_page(input.branch_id, progress.cursor)
            except CatalogRejected as error:
                return force_fail(str(error))
            if fetched.next_cursor is not None and fetched.next_cursor == progress.cursor:
                return force_fail("The export returned the same cursor twice")
            if progress.records_read + len(fetched.records) > 2_000_000:
                return force_fail("The export exceeded the two-million-record limit")
            page = await asyncio.to_thread(
                self.spool.stage_page,
                context.run_id,
                progress.next_page,
                progress.records_read,
                fetched,
            )

        finished = page.next_cursor is None
        EXPORT.set(
            context,
            ExportProgress(
                records_read=progress.records_read + page.count,
                next_page=progress.next_page + 1,
                cursor=page.next_cursor,
                finished=finished,
            ),
        )
        if finished:
            return dead_end()
        return go_to(ReadExportPage, input)


# dex:group group-id:import group-label:"Write catalog"
# dex:explanation text:"Write the next records in export order and report completion after draining the export."
class WriteRecords(Step[MigrationRequest]):
    def __init__(self, catalog: CatalogServices, spool: ExportSpool):
        self.catalog = catalog
        self.spool = spool

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=90),
            heartbeat_timeout=timedelta(seconds=90),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: MigrationRequest
    ) -> StepDecision:
        progress = EXPORT.get(context) or ExportProgress()
        written = WRITTEN.get(context)
        if written == progress.records_read:
            if progress.finished:
                return graceful_complete(MigrationResult(progress.records_read, written))
            return go_to(WaitForExport, input)

        end = min(written + WRITE_BATCH_SIZE, progress.records_read)
        # The last heartbeat can lag a successful POST. The catalog deduplicates by record number.
        resume = context.get_last_heartbeat_value(int) or written
        records = await asyncio.to_thread(self.spool.read_records, context.run_id, resume, end)
        for position, record in enumerate(records, start=resume):
            if context.is_cancellation_requested():
                raise asyncio.CancelledError
            try:
                await self.catalog.write_record(input.branch_id, record)
            except CatalogRejected as error:
                return force_fail(str(error))
            await context.heartbeat(position + 1)

        WRITTEN.set(context, end)
        if progress.finished and end == progress.records_read:
            return graceful_complete(MigrationResult(progress.records_read, end))
        return go_to(WriteRecords, input)


# dex:group group-id:import group-label:"Write catalog"
# dex:explanation text:"Wait briefly for the reader to stage more records when the writer catches up."
class WaitForExport(Step[MigrationRequest]):
    def wait_for(self, context: Context, input: MigrationRequest) -> Wait:
        progress = EXPORT.get(context) or ExportProgress()
        if progress.finished or WRITTEN.get(context) < progress.records_read:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=1)))

    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        return go_to(WriteRecords, input)


class CatalogMigration(Flow[MigrationRequest]):
    def __init__(self, catalog: CatalogServices, spool: ExportSpool):
        self.start_migration = StartMigration()
        self.read_export = ReadExportPage(catalog, spool)
        self.write_records = WriteRecords(catalog, spool)
        self.wait_for_export = WaitForExport()

    def get_steps(self) -> StepList[MigrationRequest]:
        return StepList.start_step(self.start_migration).other_steps(
            self.read_export, self.write_records, self.wait_for_export
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(EXPORT, WRITTEN)
