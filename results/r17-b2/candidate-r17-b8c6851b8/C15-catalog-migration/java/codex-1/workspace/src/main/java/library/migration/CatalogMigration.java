package library.migration;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.ChannelMap;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepDurability;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Wait;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.sql.SQLException;
import java.time.Duration;

public final class CatalogMigration implements Flow<CatalogMigration.Request> {
    private static final int MAX_RECORDS = 2_000_000;
    // At most 500 pending notices per FIFO instance, even if the writer has not started.
    private static final int PAGES_PER_QUEUE = 500;
    private static final RetryPolicy EXPORT_RETRY = RetryPolicy.newBuilder()
            .maximumAttempts(5).totalDuration(Duration.ofMinutes(10)).build();
    private static final RetryPolicy WRITE_RETRY = RetryPolicy.newBuilder()
            .maximumAttempts(8).totalDuration(Duration.ofMinutes(5)).build();

    public final Attribute<Request> request = Attribute.define("migration-request", Request.class);
    public final Attribute<Integer> recordsRead = Attribute.define("records-read", Integer.class);
    public final Attribute<Integer> recordsWritten = Attribute.define("records-written", Integer.class);
    public final Attribute<ExportStatus> exportStatus = Attribute.define("export-status", ExportStatus.class);
    public final Attribute<String> exportError = Attribute.define("export-error", String.class);
    public final ChannelMap<PageNotice> pages = ChannelMap.define("export-pages", PageNotice.class);

    private final CatalogServices catalogs;
    private final PageSpool spool;
    private final LaunchMigration launch = new LaunchMigration();
    private final ReadExportPage read = new ReadExportPage();
    private final RecordExportFailure exportFailure = new RecordExportFailure();
    private final AwaitExportPage await = new AwaitExportPage();
    private final WriteCatalogRecord write = new WriteCatalogRecord();
    private final FinishMigration finish = new FinishMigration();

    CatalogMigration(CatalogServices catalogs, PageSpool spool) {
        this.catalogs = catalogs;
        this.spool = spool;
    }

    static CatalogMigration clientDefinition() {
        // The controller registers the same schema and never executes Steps.
        return new CatalogMigration(null, null);
    }

    @Override
    public StepList<Request> getSteps() {
        return StepList.startStep(launch).otherSteps(read, exportFailure, await, write, finish);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(request, recordsRead, recordsWritten, exportStatus, exportError, pages);
    }

    public record Request(String migrationNumber, String branchId) {}
    public enum ExportStatus { READING, COMPLETE, FAILED }
    public record Result(String migrationNumber, String branchId, int recordsRead, int recordsWritten) {}
    public record ExportPosition(int pageNumber, String cursor) {}
    public record PageNotice(int pageNumber, int size, int readThrough, boolean last, String error) {}
    public record WritePosition(PageNotice page, int offset) {}

    // dex:group group-id:migration group-label:"Migration"
    // dex:explanation text:"Launch export reading and ordered catalog writing in parallel."
    final class LaunchMigration implements Step<Request> {
        @Override
        public Class<Request> getInputType() { return Request.class; }

        @Override
        public StepDecision execute(Context context, Request input) {
            request.set(context, input);
            recordsRead.set(context, 0);
            recordsWritten.set(context, 0);
            exportStatus.set(context, ExportStatus.READING);
            return StepDecision.goToMany(
                    StepMovement.of(ReadExportPage.class, new ExportPosition(0, null)),
                    StepMovement.of(AwaitExportPage.class, 0));
        }
    }

    // dex:group group-id:export group-label:"Old catalog export"
    // dex:explanation text:"Stage one export page and publish its position to the writer."
    final class ReadExportPage implements Step<ExportPosition> {
        @Override
        public Class<ExportPosition> getInputType() { return ExportPosition.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(CatalogServices.READ_TIMEOUT.plusSeconds(15))
                    .heartbeatTimeout(CatalogServices.READ_TIMEOUT.plusSeconds(20))
                    .executeRetry(EXPORT_RETRY)
                    .executeDurability(StepDurability.SYNC)
                    .onExecuteFailureProceedTo(RecordExportFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ExportPosition position) {
            int readBefore = recordsRead.get(context);
            int pageNumber = position.pageNumber();
            try {
                String runId = context.getRunId();
                PageSpool.PageInfo page = spool.findPage(runId, pageNumber);
                if (page == null) {
                    var exported = catalogs.fetchPage(request.get(context).branchId(), position.cursor());
                    if (readBefore + exported.records().size() > MAX_RECORDS) {
                        publishExportFailure(context, pageNumber, "Export exceeded " + MAX_RECORDS + " records");
                        return StepDecision.deadEnd();
                    }
                    page = spool.stagePage(runId, pageNumber, exported);
                }
                int readThrough = readBefore + page.recordCount();
                boolean last = page.nextCursor() == null;
                recordsRead.set(context, readThrough);
                pages.publish(context, queueFor(pageNumber),
                        new PageNotice(pageNumber, page.recordCount(), readThrough, last, null));
                if (last) {
                    exportStatus.set(context, ExportStatus.COMPLETE);
                    return StepDecision.deadEnd();
                }
                return StepDecision.goTo(ReadExportPage.class, new ExportPosition(pageNumber + 1, page.nextCursor()));
            } catch (CatalogServices.RejectedRequest rejected) {
                publishExportFailure(context, pageNumber, rejected.getMessage());
                return StepDecision.deadEnd();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Export page fetch was interrupted", interrupted);
            } catch (IOException retryable) {
                throw new UncheckedIOException(retryable);
            } catch (SQLException retryable) {
                throw new IllegalStateException("Could not stage export page " + pageNumber, retryable);
            }
        }
    }

    // dex:group group-id:export group-label:"Old catalog export"
    // dex:explanation text:"Notify the writer that no more pages will arrive after export retries are exhausted."
    final class RecordExportFailure implements Step<ExportPosition> {
        @Override
        public Class<ExportPosition> getInputType() { return ExportPosition.class; }

        @Override
        public StepDecision execute(Context context, ExportPosition position) {
            var error = context.getRecoveryError();
            publishExportFailure(context, position.pageNumber(),
                    "Export failed at page " + (position.pageNumber() + 1) + " (" + error.getErrorType() + ")");
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:import group-label:"New catalog import"
    // dex:explanation text:"Wait for the next export page in its original sequence."
    final class AwaitExportPage implements Step<Integer> {
        @Override
        public Class<Integer> getInputType() { return Integer.class; }

        @Override
        public Wait waitFor(Context context, Integer pageNumber) {
            return Wait.until(pages.forOne(queueFor(pageNumber)));
        }

        @Override
        public StepDecision execute(Context context, Integer pageNumber) {
            PageNotice page = pages.getConditionResults(context, queueFor(pageNumber)).get(0);
            if (page.pageNumber() != pageNumber || recordsWritten.get(context) != page.readThrough() - page.size()) {
                return StepDecision.forceFail("Unexpected export page sequence at page " + (pageNumber + 1));
            }
            if (page.size() == 0) {
                return StepDecision.goTo(FinishMigration.class, page);
            }
            return StepDecision.goTo(WriteCatalogRecord.class, new WritePosition(page, 0));
        }
    }

    // dex:group group-id:import group-label:"New catalog import"
    // dex:explanation text:"Write one record and commit its acknowledgement before scheduling the next record."
    final class WriteCatalogRecord implements Step<WritePosition> {
        @Override
        public Class<WritePosition> getInputType() { return WritePosition.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(CatalogServices.WRITE_TIMEOUT.plusSeconds(10))
                    .heartbeatTimeout(CatalogServices.WRITE_TIMEOUT.plusSeconds(15))
                    .executeRetry(WRITE_RETRY)
                    .executeDurability(StepDurability.SYNC)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, WritePosition position) {
            PageNotice page = position.page();
            try {
                var record = spool.getRecord(context.getRunId(), page.pageNumber(), position.offset());
                if (context.isCancellationRequested()) {
                    return StepDecision.deadEnd();
                }
                catalogs.writeRecord(request.get(context).branchId(), record);
            } catch (CatalogServices.RejectedRequest rejected) {
                return StepDecision.forceFail(rejected.getMessage() + " at page " + (page.pageNumber() + 1)
                        + ", record offset " + position.offset());
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Catalog write was interrupted", interrupted);
            } catch (IOException retryable) {
                throw new UncheckedIOException(retryable);
            } catch (SQLException retryable) {
                throw new IllegalStateException("Could not load staged catalog record", retryable);
            }
            int nextOffset = position.offset() + 1;
            recordsWritten.set(context, page.readThrough() - page.size() + nextOffset);
            if (nextOffset < page.size()) {
                return StepDecision.goTo(WriteCatalogRecord.class, new WritePosition(page, nextOffset));
            }
            if (page.last()) {
                return StepDecision.goTo(FinishMigration.class, page);
            }
            return StepDecision.goTo(AwaitExportPage.class, page.pageNumber() + 1);
        }
    }

    // dex:group group-id:migration group-label:"Migration"
    // dex:explanation text:"Check the final counts and report the migration outcome."
    final class FinishMigration implements Step<PageNotice> {
        @Override
        public Class<PageNotice> getInputType() { return PageNotice.class; }

        @Override
        public StepDecision execute(Context context, PageNotice finalPage) {
            int readCount = recordsRead.get(context);
            int writtenCount = recordsWritten.get(context);
            if (!finalPage.last() || readCount != finalPage.readThrough() || writtenCount != readCount) {
                return StepDecision.forceFail("Export and import counts do not reconcile");
            }
            if (finalPage.error() != null) {
                return StepDecision.forceFail(finalPage.error());
            }
            Request migration = request.get(context);
            return StepDecision.gracefulComplete(
                    new Result(migration.migrationNumber(), migration.branchId(), readCount, writtenCount));
        }
    }

    private static String queueFor(int pageNumber) {
        return "pages-" + (pageNumber / PAGES_PER_QUEUE);
    }

    private void publishExportFailure(Context context, int pageNumber, String error) {
        exportStatus.set(context, ExportStatus.FAILED);
        exportError.set(context, error);
        pages.publish(context, queueFor(pageNumber),
                new PageNotice(pageNumber, 0, recordsRead.get(context), true, error));
    }
}
