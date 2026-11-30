"""One Flow per catalog migration.

Two parallel Steps share one lifecycle: ReadExportPage fetches pages and
publishes each to the PAGES Channel; WriteRecordsPage consumes pages in FIFO
order and writes records one by one. Reading never waits for writing.
"""

from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
    dead_end, force_fail, go_to, go_to_many, graceful_complete, rpc,
)

from .services import CatalogRecord, NewCatalog, OldCatalogExport


@dataclass(frozen=True)
class MigrationRequest:
    migration_number: int
    branch_id: str


@dataclass(frozen=True)
class ReadPageRequest:
    migration_number: int
    branch_id: str
    page_number: int


@dataclass(frozen=True)
class ExportedPage:
    page_number: int
    records: list[CatalogRecord]
    is_last: bool


@dataclass(frozen=True)
class MigrationReport:
    migration_number: int
    records_read: int
    records_written: int


RECORDS_READ = Attribute("records-read", int)
RECORDS_WRITTEN = Attribute("records-written", int)
MIGRATION_STATUS = Attribute("migration-status", str)
MIGRATION_NUMBER = Attribute("migration-number", int)
BRANCH_ID = Attribute("branch-id", str)
EXPORTED_PAGES = Channel("exported-pages", ExportedPage)

WRITER_HEARTBEAT_TIMEOUT = timedelta(minutes=1)


# dex:group group-id:plan group-label:"Plan"
# dex:explanation text:"Start reading the export and writing the new catalog in parallel."
class PlanMigration(Step[MigrationRequest]):
    def execute(self, context: Context, input: MigrationRequest) -> StepDecision:
        MIGRATION_NUMBER.set(context, input.migration_number)
        BRANCH_ID.set(context, input.branch_id)
        MIGRATION_STATUS.set(context, "running")
        return go_to_many(
            StepMovement.of(
                ReadExportPage,
                ReadPageRequest(input.migration_number, input.branch_id, 0),
            ),
            StepMovement.of(WriteRecordsPage, None),
        )


# dex:group group-id:read group-label:"Read old catalog"
# dex:explanation text:"Fetch one export page, count it as read, and hand it to the writer."
class ReadExportPage(Step[ReadPageRequest]):
    def __init__(self, export: OldCatalogExport) -> None:
        self._export = export

    def get_step_options(self) -> StepOptions:
        # A page fetch can take up to a minute; read-only, so retrying is safe.
        return StepOptions(
            execute_method_timeout=timedelta(minutes=3),
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=20)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ReadPageRequest
    ) -> StepDecision:
        page = await self._export.fetch_export_page(input.branch_id, input.page_number)
        RECORDS_READ.set(context, RECORDS_READ.get(context) + len(page.records))
        EXPORTED_PAGES.publish(
            context, ExportedPage(input.page_number, page.records, page.is_last)
        )
        if page.is_last:
            return dead_end()  # the writer closes the Flow after the last page
        return go_to(
            ReadExportPage,
            ReadPageRequest(input.migration_number, input.branch_id, input.page_number + 1),
        )


# dex:group group-id:write group-label:"Write new catalog"
# dex:explanation text:"Write the next page's records to the new catalog in export order."
class WriteRecordsPage(Step[None]):
    def __init__(self, catalog: NewCatalog) -> None:
        self._catalog = catalog

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(EXPORTED_PAGES.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=WRITER_HEARTBEAT_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=60)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        page = EXPORTED_PAGES.results(context)[0]
        done = context.get_last_heartbeat_value(int) or 0  # records of this page already written
        for index in range(done, len(page.records)):
            record = page.records[index]
            await self._catalog.write_record(f"migration-record-{record.number}", record)
            if (index + 1) % 50 == 0:
                await context.heartbeat(index + 1)
        written = RECORDS_WRITTEN.get(context) + len(page.records)
        RECORDS_WRITTEN.set(context, written)
        if not page.is_last:
            return go_to(WriteRecordsPage, None)
        read = RECORDS_READ.get(context)
        if written != read:
            return force_fail(f"read {read} records but wrote {written}")
        MIGRATION_STATUS.set(context, "finished")
        return graceful_complete(MigrationReport(MIGRATION_NUMBER.get(context), read, written))


class CatalogMigrationFlow(Flow[MigrationRequest]):
    def __init__(self, export: OldCatalogExport, catalog: NewCatalog) -> None:
        self.plan_migration = PlanMigration()
        self.read_export_page = ReadExportPage(export)
        self.write_records_page = WriteRecordsPage(catalog)

    def get_steps(self) -> StepList[MigrationRequest]:
        return StepList.start_step(self.plan_migration).other_steps(
            self.read_export_page, self.write_records_page
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            RECORDS_READ, RECORDS_WRITTEN, MIGRATION_STATUS, MIGRATION_NUMBER, BRANCH_ID,
            EXPORTED_PAGES,
        )

    # dex:field attribute-key:migration-number value-type:int64 editable:false description:"Migration number"
    # dex:field attribute-key:records-read value-type:int64 editable:false description:"Records read"
    # dex:field attribute-key:records-written value-type:int64 editable:false description:"Records written"
    @rpc(name="GetDexSummary", timeout=timedelta(seconds=10))
    def get_dex_summary(self, context: Context) -> RPCResult[dict[str, object]]:
        return RPCResult({
            "migration-number": MIGRATION_NUMBER.get(context),
            "records-read": RECORDS_READ.get(context),
            "records-written": RECORDS_WRITTEN.get(context),
        })

    # dex:field attribute-key:migration-status value-type:string editable:false description:"Status" ui-slot:status
    # dex:field attribute-key:branch-id value-type:string editable:false description:"Library branch"
    # dex:field attribute-key:records-read value-type:int64 editable:false description:"Records read"
    # dex:field attribute-key:records-written value-type:int64 editable:false description:"Records written"
    @rpc(name="GetDexDisplay", timeout=timedelta(seconds=10))
    def get_dex_display(self, context: Context) -> RPCResult[dict[str, object]]:
        return RPCResult({
            "migration-status": MIGRATION_STATUS.get(context),
            "branch-id": BRANCH_ID.get(context),
            "records-read": RECORDS_READ.get(context),
            "records-written": RECORDS_WRITTEN.get(context),
        })
