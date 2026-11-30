package com.library.migration;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.Map;

/**
 * One run migrates one branch. Two parallel Steps share one lifecycle:
 * ReadExportPage fetches pages and publishes each to the "export-pages" Channel;
 * WriteMigratedPage consumes the pages in FIFO order and writes records one by one.
 * Reading never waits for writing.
 */
public class MigrationFlow implements Flow<MigrationFlow.MigrationRequest> {

    public record MigrationRequest(long migrationNumber, String branchId) {}

    public record LibraryRecord(long recordNumber, String title, Long refersToRecordNumber) {}

    /** One export page handed from the reader to the writer. */
    public record PageBatch(long migrationNumber, String branchId, int pageIndex,
                            List<LibraryRecord> records, boolean last, long totalRecordsRead) {}

    public record ReadCursor(long migrationNumber, String branchId, int pageIndex, long recordsRead) {}

    public record MigrationReport(long migrationNumber, long recordsRead, long recordsWritten) {}

    public final Attribute<String> migrationStatus = Attribute.define("migration-status", String.class);
    public final Attribute<Long> recordsRead = Attribute.define("records-read", Long.class);
    public final Attribute<Long> recordsWritten = Attribute.define("records-written", Long.class);
    public final Attribute<Boolean> readComplete = Attribute.define("read-complete", Boolean.class);
    public final Channel<PageBatch> exportPages = Channel.define("export-pages", PageBatch.class);

    private final OldCatalogExport oldCatalog;
    private final NewCatalog newCatalog;

    private final LaunchMigration launchMigration = new LaunchMigration();
    private final ReadExportPage readExportPage = new ReadExportPage();
    private final WriteMigratedPage writeMigratedPage = new WriteMigratedPage();
    private final RecordReadFailure recordReadFailure = new RecordReadFailure();
    private final RecordWriteFailure recordWriteFailure = new RecordWriteFailure();

    public MigrationFlow(OldCatalogExport oldCatalog, NewCatalog newCatalog) {
        this.oldCatalog = oldCatalog;
        this.newCatalog = newCatalog;
    }

    @Override
    public StepList<MigrationRequest> getSteps() {
        return StepList.startStep(launchMigration)
                .otherSteps(readExportPage, writeMigratedPage, recordReadFailure, recordWriteFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(migrationStatus, recordsRead, recordsWritten, readComplete, exportPages);
    }

    // dex:field attribute-key:migration-status value-type:string editable:false description:"Migration status"
    // dex:field attribute-key:records-read value-type:int64 editable:false description:"Records read from the old system"
    // dex:field attribute-key:records-written value-type:int64 editable:false description:"Records written to the new catalog"
    // dex:field attribute-key:read-complete value-type:bool editable:false description:"Whether the export has been read completely"
    @RPC(name = "GetDexSummary")
    public RPCResult<Map<String, Object>> getDexSummary(Context context) {
        String status = migrationStatus.get(context);
        Long read = recordsRead.get(context);
        Long written = recordsWritten.get(context);
        Boolean done = readComplete.get(context);
        return RPCResult.of(Map.<String, Object>of(
                "migration-status", status == null ? "unknown" : status,
                "records-read", read == null ? 0L : read,
                "records-written", written == null ? 0L : written,
                "read-complete", done != null && done));
    }

    // dex:group group-id:launch group-label:"Launch"
    // dex:explanation text:"Validate the request, reset the counters and start reading and writing in parallel."
    final class LaunchMigration implements Step<MigrationRequest> {
        @Override
        public Class<MigrationRequest> getInputType() {
            return MigrationRequest.class;
        }

        @Override
        public StepDecision execute(Context context, MigrationRequest request) {
            if (request.migrationNumber() <= 0 || request.branchId() == null || request.branchId().isBlank()) {
                migrationStatus.set(context, "rejected");
                return StepDecision.forceFail("migration number and branch are required");
            }
            migrationStatus.set(context, "running");
            recordsRead.set(context, 0L);
            recordsWritten.set(context, 0L);
            readComplete.set(context, false);
            return StepDecision.goToMany(
                    StepMovement.of(ReadExportPage.class,
                            new ReadCursor(request.migrationNumber(), request.branchId(), 0, 0L)),
                    StepMovement.of(WriteMigratedPage.class, request));
        }
    }

    // dex:group group-id:read group-label:"Read"
    // dex:explanation text:"Fetch one export page, hand it to the writer and move on to the next page."
    final class ReadExportPage implements Step<ReadCursor> {
        @Override
        public Class<ReadCursor> getInputType() {
            return ReadCursor.class;
        }

        @Override
        public StepOptions getStepOptions() {
            // A page fetch can take up to a minute; about 5 attempts of 90 s plus backoff.
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(90))
                    .heartbeatTimeout(Duration.ofSeconds(120))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(5)
                            .totalDuration(Duration.ofMinutes(15))
                            .build())
                    .onExecuteFailureProceedTo(RecordReadFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ReadCursor cursor) {
            OldCatalogExport.ExportPage page =
                    oldCatalog.fetchPage(cursor.migrationNumber(), cursor.branchId(), cursor.pageIndex());
            long read = cursor.recordsRead() + page.records().size();
            boolean last = !page.hasMore();
            // Publish, count and schedule the next page in one commit: no page is lost or duplicated.
            exportPages.publish(context, new PageBatch(cursor.migrationNumber(), cursor.branchId(),
                    cursor.pageIndex(), page.records(), last, read));
            recordsRead.set(context, read);
            if (last) {
                readComplete.set(context, true);
                return StepDecision.deadEnd();
            }
            return StepDecision.goTo(ReadExportPage.class,
                    new ReadCursor(cursor.migrationNumber(), cursor.branchId(), cursor.pageIndex() + 1, read));
        }
    }

    // dex:group group-id:write group-label:"Write"
    // dex:explanation text:"Write the oldest unwritten page to the new catalog in export order and finish after the last page."
    final class WriteMigratedPage implements Step<MigrationRequest> {
        @Override
        public Class<MigrationRequest> getInputType() {
            return MigrationRequest.class;
        }

        @Override
        public Wait waitFor(Context context, MigrationRequest request) {
            return Wait.until(exportPages.forOne());
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(10))
                    .heartbeatTimeout(Duration.ofSeconds(120))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(5)
                            .totalDuration(Duration.ofHours(1))
                            .build())
                    .addExecuteLock(AttributeLock.of(migrationStatus))
                    .onExecuteFailureProceedTo(RecordWriteFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, MigrationRequest request) {
            PageBatch batch = exportPages.getConditionResults(context).get(0);
            List<LibraryRecord> records = batch.records();
            int from = context.hasLastHeartbeatValue() ? context.getLastHeartbeatValue(Integer.class) : 0;
            for (int i = from; i < records.size(); i++) {
                LibraryRecord record = records.get(i);
                // The record number is the reference, so a repeated write after a retry is ignored.
                newCatalog.writeRecord(record.recordNumber(), record);
                if ((i + 1) % 50 == 0) {
                    context.recordHeartbeat(i + 1);
                }
            }
            Long before = recordsWritten.get(context);
            long written = (before == null ? 0L : before) + records.size();
            recordsWritten.set(context, written);
            if (!batch.last()) {
                return StepDecision.goTo(WriteMigratedPage.class, request);
            }
            if (written != batch.totalRecordsRead()) {
                migrationStatus.set(context, "failed: written " + written + " of " + batch.totalRecordsRead());
                return StepDecision.forceFail("written count differs from read count");
            }
            migrationStatus.set(context, "completed");
            return StepDecision.gracefulComplete(
                    new MigrationReport(request.migrationNumber(), batch.totalRecordsRead(), written));
        }
    }

    // dex:group group-id:read group-label:"Read"
    // dex:explanation text:"Record that reading the export failed after all retries and fail the migration."
    final class RecordReadFailure implements Step<ReadCursor> {
        @Override
        public Class<ReadCursor> getInputType() {
            return ReadCursor.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(migrationStatus)).build();
        }

        @Override
        public StepDecision execute(Context context, ReadCursor cursor) {
            migrationStatus.set(context, "failed: reading page " + cursor.pageIndex());
            return StepDecision.forceFail("export page " + cursor.pageIndex() + " could not be read");
        }
    }

    // dex:group group-id:write group-label:"Write"
    // dex:explanation text:"Record that writing to the new catalog failed after all retries and fail the migration."
    final class RecordWriteFailure implements Step<MigrationRequest> {
        @Override
        public Class<MigrationRequest> getInputType() {
            return MigrationRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(migrationStatus)).build();
        }

        @Override
        public StepDecision execute(Context context, MigrationRequest request) {
            migrationStatus.set(context, "failed: writing to the new catalog");
            return StepDecision.forceFail("records could not be written to the new catalog");
        }
    }
}
