"""Durable, pipelined migration of one library branch."""

import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext,
    Attribute,
    ChannelMap,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepDurability,
    StepList,
    StepMovement,
    StepOptions,
    Wait,
    dead_end,
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
)

from catalog_services import CatalogRejected, CatalogServices, PageSpool

MAX_RECORDS = 2_000_000
WRITE_BATCH_SIZE = 25


@dataclass(frozen=True)
class MigrationRequest:
    migration_number: str
    branch_id: str


@dataclass(frozen=True)
class MigrationTotals:
    records_read: int
    records_written: int


@dataclass(frozen=True)
class ExportPosition:
    page_number: int
    cursor: str | None


@dataclass(frozen=True)
class WritePosition:
    page_number: int
    offset: int


MIGRATION = Attribute("migration", MigrationRequest)
RECORDS_READ = Attribute("records-read", int)
RECORDS_WRITTEN = Attribute("records-written", int)
EXPORT_COMPLETE = Attribute("export-complete", bool)
PAGE_READY = ChannelMap("page-ready", int)


def page_queue(page_number: int) -> str:
    # Each FIFO holds at most 500 notifications, even if the writer is stalled.
    return str(page_number // 500)


# dex:group group-id:start group-label:"Start migration"
# dex:explanation text:"Start the export reader and the ordered catalog writer."
class BeginMigration(Step[MigrationRequest]):
    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        MIGRATION.set(context, input)
        return go_to_many(
            StepMovement.of(ReadExportPage, ExportPosition(0, None)),
            StepMovement.of(AwaitExportPage, 0),
        )


# dex:group group-id:export group-label:"Export catalog"
# dex:explanation text:"Save the next export page and advance the read count and cursor."
class ReadExportPage(Step[ExportPosition]):
    def __init__(self, services: CatalogServices, spool: PageSpool) -> None:
        self.services = services
        self.spool = spool

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=95),
            heartbeat_timeout=timedelta(seconds=95),
            execute_durability=StepDurability.SYNC,
            execute_retry=RetryPolicy(maximum_attempts=8),
        )

    async def execute(self, context: AsyncContext, input: ExportPosition) -> StepDecision:
        migration = MIGRATION.get(context)
        read = RECORDS_READ.get(context)
        page = await asyncio.to_thread(self.spool.get, context.run_id, input.page_number)
        if page is None:
            try:
                async with asyncio.timeout(80):
                    page = await self.services.fetch_page(migration.branch_id, input.cursor)
            except CatalogRejected as error:
                return force_fail(str(error))
            if read + len(page.records) > MAX_RECORDS:
                return force_fail("Export exceeds 2 million records")
            page = await asyncio.to_thread(
                self.spool.save, context.run_id, input.page_number, page
            )

        RECORDS_READ.set(context, read + len(page.records))
        PAGE_READY.publish(context, page_queue(input.page_number), input.page_number)
        if page.next_cursor is None:
            EXPORT_COMPLETE.set(context, True)
            return dead_end()
        return go_to(ReadExportPage, ExportPosition(input.page_number + 1, page.next_cursor))


# dex:group group-id:import group-label:"Write catalog"
# dex:explanation text:"Wait until the next page is stored and available to the writer."
class AwaitExportPage(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:
        return Wait.until(PAGE_READY.for_one(page_queue(input)))

    def execute(self, context: Context, input: int) -> StepDecision:
        if tuple(PAGE_READY.results(context, page_queue(input))) != (input,):
            return force_fail(f"Expected export page {input + 1}")
        return go_to(WriteCatalogBatch, WritePosition(input, 0))


# dex:group group-id:import group-label:"Write catalog"
# dex:explanation text:"Write records sequentially and checkpoint the acknowledged count."
class WriteCatalogBatch(Step[WritePosition]):
    def __init__(self, services: CatalogServices, spool: PageSpool) -> None:
        self.services = services
        self.spool = spool

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=60),
            heartbeat_timeout=timedelta(seconds=60),
            execute_durability=StepDurability.SYNC,
            execute_retry=RetryPolicy(maximum_attempts=8),
        )

    async def execute(self, context: AsyncContext, input: WritePosition) -> StepDecision:
        page = await asyncio.to_thread(self.spool.get, context.run_id, input.page_number)
        if page is None:
            raise RuntimeError(f"Export page {input.page_number + 1} is missing from the spool")

        migration = MIGRATION.get(context)
        written = RECORDS_WRITTEN.get(context)
        batch = page.records[input.offset : input.offset + WRITE_BATCH_SIZE]
        for record in batch:
            if context.is_cancellation_requested():
                raise asyncio.CancelledError
            try:
                async with asyncio.timeout(6):
                    await self.services.write_record(migration.branch_id, record)
            except CatalogRejected as error:
                RECORDS_WRITTEN.set(context, written)
                return force_fail(f"Record {record.record_number}: {error}")
            written += 1

        RECORDS_WRITTEN.set(context, written)
        next_offset = input.offset + len(batch)
        if next_offset < len(page.records):
            return go_to(WriteCatalogBatch, WritePosition(input.page_number, next_offset))
        if page.next_cursor is not None:
            return go_to(AwaitExportPage, input.page_number + 1)

        read = RECORDS_READ.get(context)
        if not EXPORT_COMPLETE.get(context) or read != written:
            return force_fail(f"Final counts disagree: {read} read, {written} written")
        return graceful_complete(MigrationTotals(read, written))


class CatalogMigration(Flow[MigrationRequest]):
    def __init__(self, services: CatalogServices, spool: PageSpool) -> None:
        self.begin = BeginMigration()
        self.read_page = ReadExportPage(services, spool)
        self.await_page = AwaitExportPage()
        self.write_batch = WriteCatalogBatch(services, spool)

    def get_steps(self) -> StepList[MigrationRequest]:
        return StepList.start_step(self.begin).other_steps(
            self.read_page, self.await_page, self.write_batch
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            MIGRATION, RECORDS_READ, RECORDS_WRITTEN, EXPORT_COMPLETE, PAGE_READY
        )
