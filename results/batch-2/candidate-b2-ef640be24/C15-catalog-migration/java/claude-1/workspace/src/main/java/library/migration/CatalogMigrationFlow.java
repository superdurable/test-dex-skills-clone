package library.migration;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/**
 * One migration of one library branch. Two parallel Steps share one lifecycle:
 * the reader fetches export pages back to back and queues them; the writer drains the queue
 * in order, one record per call. Reading never waits for writing.
 */
public class CatalogMigrationFlow implements Flow<MigrationRequest> {
    public final Attribute<Long> recordsRead = Attribute.define("records-read", Long.class);
    public final Attribute<Long> recordsWritten = Attribute.define("records-written", Long.class);
    /** FIFO of export pages: the order of the export is the order of writing. */
    public final Channel<ExportPage> exportedPages = Channel.define("exported-pages", ExportPage.class);

    private final OldCatalog oldCatalog;
    private final NewCatalog newCatalog;
    private final StartMigration startMigration = new StartMigration();
    private final ReadExportPage readExportPage = new ReadExportPage();
    private final WriteExportPage writeExportPage = new WriteExportPage();

    public CatalogMigrationFlow(OldCatalog oldCatalog, NewCatalog newCatalog) {
        this.oldCatalog = oldCatalog;
        this.newCatalog = newCatalog;
    }

    @Override
    public StepList<MigrationRequest> getSteps() {
        return StepList.startStep(startMigration).otherSteps(readExportPage, writeExportPage);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(recordsRead, recordsWritten, exportedPages);
    }

    /** Work item of the reader loop. */
    public record ReadPage(long migrationNumber, String branchId, int pageIndex) {}

    /** Work item of the writer loop. */
    public record WriteNext(long migrationNumber) {}

    // dex:group group-id:start group-label:"Start"
    // dex:explanation text:"Set both counters to zero and start the reader and the writer in parallel."
    final class StartMigration implements Step<MigrationRequest> {
        @Override
        public Class<MigrationRequest> getInputType() {
            return MigrationRequest.class;
        }

        @Override
        public StepDecision execute(Context context, MigrationRequest request) {
            recordsRead.set(context, 0L);
            recordsWritten.set(context, 0L);
            return StepDecision.goToMany(
                    StepMovement.of(ReadExportPage.class,
                            new ReadPage(request.migrationNumber(), request.branchId(), 0)),
                    StepMovement.of(WriteExportPage.class, new WriteNext(request.migrationNumber())));
        }
    }

    // dex:group group-id:read group-label:"Read old catalog"
    // dex:explanation text:"Fetch one export page, queue it for the writer, and continue with the next page without waiting for writing."
    final class ReadExportPage implements Step<ReadPage> {
        @Override
        public Class<ReadPage> getInputType() {
            return ReadPage.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(3))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(10).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ReadPage work) {
            ExportPage page = oldCatalog.fetchPage(work.migrationNumber(), work.branchId(), work.pageIndex());
            exportedPages.publish(context, page);
            // Absolute value (not an increment) so a retried attempt cannot double count.
            recordsRead.set(context, page.firstRecordNumber() - 1 + page.records().size());
            if (page.last()) {
                return StepDecision.deadEnd();
            }
            return StepDecision.goTo(ReadExportPage.class,
                    new ReadPage(work.migrationNumber(), work.branchId(), work.pageIndex() + 1));
        }
    }

    // dex:group group-id:write group-label:"Write new catalog"
    // dex:explanation text:"Write the next queued page to the new catalog one record at a time, in export order, and finish after the last page."
    final class WriteExportPage implements Step<WriteNext> {
        @Override
        public Class<WriteNext> getInputType() {
            return WriteNext.class;
        }

        @Override
        public Wait waitFor(Context context, WriteNext work) {
            return Wait.until(exportedPages.forOne());
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(30))
                    .heartbeatTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(10).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, WriteNext work) {
            ExportPage page = exportedPages.getConditionResults(context).get(0);
            List<String> records = page.records();
            // Resume point after a retry; repeated writes are ignored by the new catalog anyway.
            int from = context.hasLastHeartbeatValue() ? context.getLastHeartbeatValue(Integer.class) : 0;
            for (int i = from; i < records.size(); i++) {
                newCatalog.writeRecord(work.migrationNumber(), page.firstRecordNumber() + i, records.get(i));
                context.recordHeartbeat(i + 1);
            }
            long written = page.firstRecordNumber() - 1 + records.size();
            recordsWritten.set(context, written);
            if (page.last()) {
                // The last page is the last record read; everything read is now written.
                return StepDecision.gracefulComplete(
                        new MigrationReport(work.migrationNumber(), written, written));
            }
            return StepDecision.goTo(WriteExportPage.class, work);
        }
    }
}
