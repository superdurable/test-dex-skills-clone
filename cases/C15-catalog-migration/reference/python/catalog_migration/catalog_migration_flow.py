"""CatalogMigrationFlow: read export pages while a single writer stores the records in order."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Wait,
    dead_end,
    go_to,
    go_to_many,
    graceful_complete,
)

from catalog_migration.catalog_services import CatalogRecord, NewCatalog, OldCatalogExport


@dataclass(frozen=True)
class CatalogMigration:
    migration_number: str = field(metadata={"dex_json_name": "migrationNumber"})
    branch_id: str = field(metadata={"dex_json_name": "branchId"})


@dataclass(frozen=True)
class ExportReadPosition:
    branch_id: str = field(metadata={"dex_json_name": "branchId"})
    # An empty cursor is the export's first page.
    page_cursor: str = field(metadata={"dex_json_name": "pageCursor"})
    records_read: int = field(metadata={"dex_json_name": "recordsRead"})


@dataclass(frozen=True)
class CatalogWriterProgress:
    records_written: int = field(metadata={"dex_json_name": "recordsWritten"})


@dataclass(frozen=True)
class FinishReadingInput:
    records_read: int = field(metadata={"dex_json_name": "recordsRead"})


@dataclass(frozen=True)
class RecordToWrite:
    """One record to write, or the end marker published after the last record."""

    end_of_export: bool = field(metadata={"dex_json_name": "endOfExport"})
    record: CatalogRecord | None = None
    # Set on the end marker: how many records the reader published.
    records_read: int | None = field(default=None, metadata={"dex_json_name": "recordsRead"})


@dataclass(frozen=True)
class MigrationReport:
    records_read: int = field(metadata={"dex_json_name": "recordsRead"})
    records_written: int = field(metadata={"dex_json_name": "recordsWritten"})


RECORDS_READ = Attribute("records-read", int)
RECORDS_WRITTEN = Attribute("records-written", int)
# The writer is this Channel's only consumer; publish order is the export order.
RECORDS_TO_WRITE = Channel("recordsToWrite", RecordToWrite)


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Start the export reader and the catalog writer side by side."
class StartMigration(Step[CatalogMigration]):
    def execute(self, context: Context, input: CatalogMigration) -> StepDecision:
        RECORDS_READ.set(context, 0)
        RECORDS_WRITTEN.set(context, 0)
        return go_to_many(
            StepMovement.of(
                ReadExportPage,
                ExportReadPosition(branch_id=input.branch_id, page_cursor="", records_read=0),
            ),
            StepMovement.of(WriteCatalogRecord, CatalogWriterProgress(records_written=0)),
        )


# A page takes up to a minute; the blocking client stops waiting before the 2-minute method timeout.
EXPORT_CALL_TIMEOUT = timedelta(seconds=90)


# dex:group group-id:reading group-label:"Reading"
# dex:explanation text:"Fetch one export page and publish its records to the writer in export order."
class ReadExportPage(Step[ExportReadPosition]):
    def __init__(self, old_catalog: OldCatalogExport) -> None:
        self.old_catalog = old_catalog

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            # The export call sends no heartbeat; the default heartbeat timeout is 1 minute.
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=5), maximum_interval=timedelta(minutes=5)
            ),
        )

    def execute(self, context: Context, input: ExportReadPosition) -> StepDecision:
        page = self.old_catalog.fetch_export_page(
            input.branch_id, input.page_cursor, EXPORT_CALL_TIMEOUT
        )
        for record in page.records:
            RECORDS_TO_WRITE.publish(context, RecordToWrite(end_of_export=False, record=record))
        read_so_far = input.records_read + len(page.records)
        RECORDS_READ.set(context, read_so_far)
        if page.next_page_cursor is not None:
            return go_to(
                ReadExportPage,
                ExportReadPosition(
                    branch_id=input.branch_id,
                    page_cursor=page.next_page_cursor,
                    records_read=read_so_far,
                ),
            )
        return go_to(FinishReading, FinishReadingInput(records_read=read_so_far))


# dex:group group-id:reading group-label:"Reading"
# dex:explanation text:"Publish the end marker after the last record, so the writer finishes after every write."
class FinishReading(Step[FinishReadingInput]):
    def execute(self, context: Context, input: FinishReadingInput) -> StepDecision:
        RECORDS_TO_WRITE.publish(
            context, RecordToWrite(end_of_export=True, records_read=input.records_read)
        )
        return dead_end()


# dex:group group-id:writing group-label:"Writing"
# dex:explanation text:"Write the next record to the new catalog, or finish the migration at the end marker."
class WriteCatalogRecord(Step[CatalogWriterProgress]):
    def __init__(self, new_catalog: NewCatalog) -> None:
        self.new_catalog = new_catalog

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=1),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1), maximum_interval=timedelta(minutes=1)
            ),
        )

    def wait_for(self, context: Context, input: CatalogWriterProgress) -> Wait:
        return Wait.until(RECORDS_TO_WRITE.for_one())

    def execute(self, context: Context, input: CatalogWriterProgress) -> StepDecision:
        messages = RECORDS_TO_WRITE.results(context)
        if not messages:
            raise RuntimeError("no record was delivered to the writer")
        message = messages[0]
        if message.end_of_export:
            return graceful_complete(
                MigrationReport(
                    records_read=message.records_read or 0,
                    records_written=input.records_written,
                )
            )
        if message.record is None:
            raise RuntimeError("a record message without a record")
        # The record number is the catalog's reference, so a retried write is ignored.
        self.new_catalog.write_record(message.record.record_number, message.record)
        written_so_far = input.records_written + 1
        RECORDS_WRITTEN.set(context, written_so_far)
        return go_to(WriteCatalogRecord, CatalogWriterProgress(records_written=written_so_far))


class CatalogMigrationFlow(Flow[CatalogMigration]):
    def __init__(self, old_catalog: OldCatalogExport, new_catalog: NewCatalog) -> None:
        self.start_migration = StartMigration()
        self.read_export_page = ReadExportPage(old_catalog)
        self.finish_reading = FinishReading()
        self.write_catalog_record = WriteCatalogRecord(new_catalog)

    def get_steps(self) -> StepList[CatalogMigration]:
        return StepList.start_step(self.start_migration).other_steps(
            self.read_export_page,
            self.finish_reading,
            self.write_catalog_record,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(RECORDS_READ, RECORDS_WRITTEN, RECORDS_TO_WRITE)
