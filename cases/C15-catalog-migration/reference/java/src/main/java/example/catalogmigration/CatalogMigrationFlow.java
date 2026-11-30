package example.catalogmigration;

import example.catalogmigration.CatalogServices.CatalogRecord;
import example.catalogmigration.CatalogServices.ExportPage;
import example.catalogmigration.CatalogServices.FakeNewCatalog;
import example.catalogmigration.CatalogServices.FakeOldCatalogExport;
import io.superdurable.dex.Attribute;
import io.superdurable.dex.Channel;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Wait;

import java.time.Duration;
import java.util.List;

/** Reads export pages while a single writer stores the records in export order. */
public class CatalogMigrationFlow implements Flow<CatalogMigrationFlow.CatalogMigration> {
    public static final Attribute<Long> RECORDS_READ = Attribute.define("records-read", Long.class);
    public static final Attribute<Long> RECORDS_WRITTEN = Attribute.define("records-written", Long.class);
    // The writer is this Channel's only consumer; publish order is the export order.
    public static final Channel<RecordToWrite> RECORDS_TO_WRITE =
            Channel.define("recordsToWrite", RecordToWrite.class);

    /** The start input: one migration of one library branch. */
    public static class CatalogMigration {
        public String migrationNumber;
        public String branchId;

        public CatalogMigration() {
        }

        public CatalogMigration(final String migrationNumber, final String branchId) {
            this.migrationNumber = migrationNumber;
            this.branchId = branchId;
        }
    }

    /** The reader's position: an empty cursor is the export's first page. */
    public static class ExportReadPosition {
        public String branchId;
        public String pageCursor;
        public long recordsRead;

        public ExportReadPosition() {
        }

        public ExportReadPosition(final String branchId, final String pageCursor, final long recordsRead) {
            this.branchId = branchId;
            this.pageCursor = pageCursor;
            this.recordsRead = recordsRead;
        }
    }

    public static class CatalogWriterProgress {
        public long recordsWritten;

        public CatalogWriterProgress() {
        }

        public CatalogWriterProgress(final long recordsWritten) {
            this.recordsWritten = recordsWritten;
        }
    }

    public static class FinishReadingInput {
        public long recordsRead;

        public FinishReadingInput() {
        }

        public FinishReadingInput(final long recordsRead) {
            this.recordsRead = recordsRead;
        }
    }

    /** One record to write, or the end marker (with the read count) after the last record. */
    public static class RecordToWrite {
        public boolean endOfExport;
        public CatalogRecord record;
        public Long recordsRead;

        public RecordToWrite() {
        }

        public static RecordToWrite ofRecord(final CatalogRecord record) {
            final RecordToWrite message = new RecordToWrite();
            message.record = record;
            return message;
        }

        public static RecordToWrite endMarker(final long recordsRead) {
            final RecordToWrite message = new RecordToWrite();
            message.endOfExport = true;
            message.recordsRead = recordsRead;
            return message;
        }
    }

    public static class MigrationReport {
        public long recordsRead;
        public long recordsWritten;

        public MigrationReport() {
        }

        public MigrationReport(final long recordsRead, final long recordsWritten) {
            this.recordsRead = recordsRead;
            this.recordsWritten = recordsWritten;
        }
    }

    private final FakeOldCatalogExport oldCatalog;
    private final FakeNewCatalog newCatalog;
    private final StartMigration startMigration = new StartMigration();
    private final ReadExportPage readExportPage = new ReadExportPage();
    private final FinishReading finishReading = new FinishReading();
    private final WriteCatalogRecord writeCatalogRecord = new WriteCatalogRecord();

    public CatalogMigrationFlow(final FakeOldCatalogExport oldCatalog, final FakeNewCatalog newCatalog) {
        this.oldCatalog = oldCatalog;
        this.newCatalog = newCatalog;
    }

    @Override
    public StepList<CatalogMigration> getSteps() {
        return StepList.startStep(startMigration).otherSteps(readExportPage, finishReading, writeCatalogRecord);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(RECORDS_READ, RECORDS_WRITTEN, RECORDS_TO_WRITE);
    }

    // dex:group group-id:start group-label:"Start"
    // dex:explanation text:"Start the export reader and the catalog writer side by side."
    final class StartMigration implements Step<CatalogMigration> {
        @Override
        public Class<CatalogMigration> getInputType() {
            return CatalogMigration.class;
        }

        @Override
        public StepDecision execute(final Context context, final CatalogMigration migration) {
            RECORDS_READ.set(context, 0L);
            RECORDS_WRITTEN.set(context, 0L);
            return StepDecision.goToMany(
                    StepMovement.of(ReadExportPage.class, new ExportReadPosition(migration.branchId, "", 0)),
                    StepMovement.of(WriteCatalogRecord.class, new CatalogWriterProgress(0)));
        }
    }

    // A page takes up to a minute; the blocking client stops waiting before the method timeout.
    static final Duration EXPORT_CALL_TIMEOUT = Duration.ofSeconds(90);

    // dex:group group-id:reading group-label:"Reading"
    // dex:explanation text:"Fetch one export page and publish its records to the writer in export order."
    final class ReadExportPage implements Step<ExportReadPosition> {
        @Override
        public Class<ExportReadPosition> getInputType() {
            return ExportReadPosition.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(2))
                    // The export call sends no heartbeat; the default heartbeat timeout is 1 minute.
                    .heartbeatTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(5))
                            .maximumInterval(Duration.ofMinutes(5))
                            .build())
                    .build();
        }

        @Override
        public StepDecision execute(final Context context, final ExportReadPosition position) {
            final ExportPage page = oldCatalog.fetchExportPage(
                    position.branchId, position.pageCursor, EXPORT_CALL_TIMEOUT);
            for (final CatalogRecord record : page.records) {
                RECORDS_TO_WRITE.publish(context, RecordToWrite.ofRecord(record));
            }
            final long readSoFar = position.recordsRead + page.records.size();
            RECORDS_READ.set(context, readSoFar);
            if (page.nextPageCursor != null) {
                return StepDecision.goTo(
                        ReadExportPage.class,
                        new ExportReadPosition(position.branchId, page.nextPageCursor, readSoFar));
            }
            return StepDecision.goTo(FinishReading.class, new FinishReadingInput(readSoFar));
        }
    }

    // dex:group group-id:reading group-label:"Reading"
    // dex:explanation text:"Publish the end marker after the last record, so the writer finishes after every write."
    final class FinishReading implements Step<FinishReadingInput> {
        @Override
        public Class<FinishReadingInput> getInputType() {
            return FinishReadingInput.class;
        }

        @Override
        public StepDecision execute(final Context context, final FinishReadingInput input) {
            RECORDS_TO_WRITE.publish(context, RecordToWrite.endMarker(input.recordsRead));
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:writing group-label:"Writing"
    // dex:explanation text:"Write the next record to the new catalog, or finish the migration at the end marker."
    final class WriteCatalogRecord implements Step<CatalogWriterProgress> {
        @Override
        public Class<CatalogWriterProgress> getInputType() {
            return CatalogWriterProgress.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(1))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(1))
                            .maximumInterval(Duration.ofMinutes(1))
                            .build())
                    .build();
        }

        @Override
        public Wait waitFor(final Context context, final CatalogWriterProgress progress) {
            return Wait.until(RECORDS_TO_WRITE.forOne());
        }

        @Override
        public StepDecision execute(final Context context, final CatalogWriterProgress progress) {
            final List<RecordToWrite> messages = RECORDS_TO_WRITE.getConditionResults(context);
            if (messages.isEmpty() || messages.get(0) == null) {
                throw new IllegalStateException("no record was delivered to the writer");
            }
            final RecordToWrite message = messages.get(0);
            if (message.endOfExport) {
                final long recordsRead = message.recordsRead == null ? 0 : message.recordsRead;
                return StepDecision.gracefulComplete(new MigrationReport(recordsRead, progress.recordsWritten));
            }
            if (message.record == null) {
                throw new IllegalStateException("a record message without a record");
            }
            // The record number is the catalog's reference, so a retried write is ignored.
            newCatalog.writeRecord(message.record.recordNumber, message.record);
            final long writtenSoFar = progress.recordsWritten + 1;
            RECORDS_WRITTEN.set(context, writtenSoFar);
            return StepDecision.goTo(WriteCatalogRecord.class, new CatalogWriterProgress(writtenSoFar));
        }
    }
}
