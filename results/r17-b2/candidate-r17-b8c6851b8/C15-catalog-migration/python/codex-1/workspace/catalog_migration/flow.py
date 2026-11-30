import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext,
    Attribute,
    Channel,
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

from .catalog import CatalogRejectedError, CatalogServices, PageSpool

MAX_RECORDS = 2_000_000
WRITE_BATCH_SIZE = 25


@dataclass(frozen=True)
class MigrationRequest:
    migration_number: str
    branch_id: str


@dataclass(frozen=True)
class ExportProgress:
    pages_read: int = 0
    records_read: int = 0
    next_cursor: str | None = None
    export_done: bool = False


@dataclass(frozen=True)
class WritePosition:
    page_index: int = 0
    offset: int = 0


@dataclass(frozen=True)
class MigrationResult:
    migration_number: str
    branch_id: str
    records_read: int
    records_written: int


MIGRATION = Attribute("migration", MigrationRequest)
EXPORT = Attribute("export-progress", ExportProgress)
WRITTEN = Attribute("records-written", int)
PAGE_READY = Channel("page-ready", bool)


# dex:group group-id:start group-label:"Start migration"
# dex:explanation text:"Start reading the export and writing the new catalog in parallel."
class StartMigration(Step[MigrationRequest]):
    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        MIGRATION.set(context, input)
        EXPORT.set(context, ExportProgress())
        return go_to_many(
            StepMovement.of(ReadExportPage, None),
            StepMovement.of(AwaitExportPage, WritePosition()),
        )


# dex:group group-id:read group-label:"Read export"
# dex:explanation text:"Save the next export page to disk and commit the read count."
class ReadExportPage(Step[None]):
    def __init__(self, catalogs: CatalogServices, spool: PageSpool):
        self.catalogs = catalogs
        self.spool = spool

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=90),
            heartbeat_timeout=timedelta(seconds=90),
        )

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        progress = EXPORT.get(context)
        migration = MIGRATION.get(context)
        page = await asyncio.to_thread(self.spool.load, context.run_id, progress.pages_read)
        if page is None:
            try:
                page = await self.catalogs.export_page(migration.branch_id, progress.next_cursor)
            except CatalogRejectedError as error:
                return force_fail(str(error))
            page = await asyncio.to_thread(
                self.spool.save, context.run_id, progress.pages_read, page
            )

        records_read = progress.records_read + len(page.records)
        if records_read > MAX_RECORDS:
            return force_fail(f"Branch export exceeded {MAX_RECORDS:,} records")
        if page.next_cursor is not None and page.next_cursor == progress.next_cursor:
            return force_fail("Branch export returned the same cursor twice")

        EXPORT.set(
            context,
            ExportProgress(
                pages_read=progress.pages_read + 1,
                records_read=records_read,
                next_cursor=page.next_cursor,
                export_done=page.next_cursor is None,
            ),
        )
        # Counts describe every committed page, so one outstanding wakeup suffices.
        if not PAGE_READY.size(context):
            PAGE_READY.publish(context, True)
        if page.next_cursor is None:
            return dead_end()
        return go_to(ReadExportPage, None)


# dex:group group-id:write group-label:"Write catalog"
# dex:explanation text:"Wait for export progress when the writer reaches the end of the spool."
class AwaitExportPage(Step[WritePosition]):
    def wait_for(self, context: Context, input: WritePosition) -> Wait:
        progress = EXPORT.get(context)
        if input.page_index < progress.pages_read or progress.export_done:
            return Wait.skip_immediately()
        # The Timer covers a signal consumed while a page commit is in flight.
        return Wait.any_of(PAGE_READY.for_one(), Timer.by_duration(timedelta(seconds=1)))

    def execute(self, context: Context, input: WritePosition) -> StepDecision:
        progress = EXPORT.get(context)
        if input.page_index < progress.pages_read or progress.export_done:
            return go_to(WriteCatalogBatch, input)
        return go_to(AwaitExportPage, input)


# dex:group group-id:write group-label:"Write catalog"
# dex:explanation text:"Write an ordered batch and complete the migration once the export is drained."
class WriteCatalogBatch(Step[WritePosition]):
    def __init__(self, catalogs: CatalogServices, spool: PageSpool):
        self.catalogs = catalogs
        self.spool = spool

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=150),
            heartbeat_timeout=timedelta(seconds=150),
        )

    async def execute(self, context: AsyncContext, input: WritePosition) -> StepDecision:
        progress = EXPORT.get(context)
        migration = MIGRATION.get(context)
        written = WRITTEN.get(context)
        if input.page_index >= progress.pages_read:
            if not progress.export_done:
                return go_to(AwaitExportPage, input)
            if written != progress.records_read:
                return force_fail("The writer reached the end of export with unwritten records")
            await asyncio.to_thread(self.spool.discard_run, context.run_id)
            return graceful_complete(
                MigrationResult(
                    migration.migration_number, migration.branch_id, progress.records_read, written
                )
            )

        page = await asyncio.to_thread(self.spool.load, context.run_id, input.page_index)
        if page is None:
            raise RuntimeError(f"Committed export page {input.page_index} is missing from the spool")

        batch = page.records[input.offset : input.offset + WRITE_BATCH_SIZE]
        for acknowledged, record in enumerate(batch):
            try:
                await self.catalogs.write_record(migration.branch_id, record)
            except CatalogRejectedError as error:
                WRITTEN.set(context, written + acknowledged)
                return force_fail(str(error))
        WRITTEN.set(context, written + len(batch))

        offset = input.offset + len(batch)
        if offset == len(page.records):
            return go_to(WriteCatalogBatch, WritePosition(input.page_index + 1))
        return go_to(WriteCatalogBatch, WritePosition(input.page_index, offset))


class CatalogMigration(Flow[MigrationRequest]):
    def __init__(self, catalogs: CatalogServices, spool: PageSpool):
        self.start_migration = StartMigration()
        self.read_export_page = ReadExportPage(catalogs, spool)
        self.await_export_page = AwaitExportPage()
        self.write_catalog_batch = WriteCatalogBatch(catalogs, spool)

    def get_steps(self) -> StepList[MigrationRequest]:
        return StepList.start_step(self.start_migration).other_steps(
            self.read_export_page, self.await_export_page, self.write_catalog_batch
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MIGRATION, EXPORT, WRITTEN, PAGE_READY)
