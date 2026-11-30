package library.migration;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.ChannelMap;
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

import java.io.IOException;
import java.io.UncheckedIOException;
import java.time.Duration;

public final class CatalogMigration implements Flow<Void> {
    public record Migration(String migrationNumber, String branchId) {}
    public record Counts(int recordsRead, int recordsWritten) {}
    public enum ExportStatus { READING, COMPLETE, FAILED }

    record ExportPosition(int pageIndex, String cursor) {}
    record PageReady(int recordCount, boolean endOfExport, String failure) {}
    record WritePosition(int pageIndex, int recordIndex, int recordCount) {}

    final Attribute<Migration> migration = Attribute.define("migration", Migration.class);
    final Attribute<Integer> recordsRead = Attribute.define("records-read", Integer.class);
    final Attribute<Integer> recordsWritten = Attribute.define("records-written", Integer.class);
    final Attribute<ExportStatus> exportStatus = Attribute.define("export-status", ExportStatus.class);
    private final ChannelMap<PageReady> pageReady = ChannelMap.define("page-ready", PageReady.class);

    private final CatalogServices services;
    private final PageSpool spool;
    private final StartMigration startMigration = new StartMigration();
    private final FetchPage fetchPage = new FetchPage();
    private final ExportFailed exportFailed = new ExportFailed();
    private final AwaitPage awaitPage = new AwaitPage();
    private final WriteRecord writeRecord = new WriteRecord();

    CatalogMigration(CatalogServices services, PageSpool spool) {
        this.services = services;
        this.spool = spool;
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(migration, recordsRead, recordsWritten, exportStatus, pageReady);
    }

    @Override
    public StepList<Void> getSteps() {
        return StepList.startStep(startMigration).otherSteps(fetchPage, exportFailed, awaitPage, writeRecord);
    }

    // dex:group group-id:start group-label:"Start"
    // dex:explanation text:"Start the export reader and ordered catalog writer in parallel."
    final class StartMigration implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepDecision execute(Context context, Void ignored) {
            return StepDecision.goToMany(
                    StepMovement.of(FetchPage.class, new ExportPosition(0, null)),
                    StepMovement.of(AwaitPage.class, 0));
        }
    }

    // dex:group group-id:read group-label:"Read export"
    // dex:explanation text:"Stage the next export page durably and hand it to the writer."
    final class FetchPage implements Step<ExportPosition> {
        @Override
        public Class<ExportPosition> getInputType() {
            return ExportPosition.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(90))
                    .heartbeatTimeout(Duration.ofSeconds(90))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(8).build())
                    .onExecuteFailureProceedTo(ExportFailed.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ExportPosition position) {
            CatalogServices.Page page;
            try {
                page = spool.stage(context.getRunId(), position.pageIndex(),
                        migration.get(context).branchId(), position.cursor(), services);
            } catch (IOException failure) {
                throw new UncheckedIOException(failure);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Export fetch interrupted", interrupted);
            }

            int pageSize = page.records().size();
            recordsRead.set(context, recordsRead.get(context) + pageSize);
            int nextPage = position.pageIndex() + 1;
            pageReady.publish(context, Integer.toString(position.pageIndex()), new PageReady(pageSize, false, null));
            if (page.nextCursor() != null) {
                return StepDecision.goTo(FetchPage.class, new ExportPosition(nextPage, page.nextCursor()));
            }
            exportStatus.set(context, ExportStatus.COMPLETE);
            pageReady.publish(context, Integer.toString(nextPage), new PageReady(0, true, null));
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:read group-label:"Read export"
    // dex:explanation text:"Tell the writer to drain the staged pages and report the export failure."
    final class ExportFailed implements Step<ExportPosition> {
        @Override
        public Class<ExportPosition> getInputType() {
            return ExportPosition.class;
        }

        @Override
        public StepDecision execute(Context context, ExportPosition position) {
            exportStatus.set(context, ExportStatus.FAILED);
            String message = "Export retries exhausted on page " + (position.pageIndex() + 1);
            pageReady.publish(context, Integer.toString(position.pageIndex()), new PageReady(0, true, message));
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:write group-label:"Write catalog"
    // dex:explanation text:"Wait for the next page in export order or finish when the export has drained."
    final class AwaitPage implements Step<Integer> {
        @Override
        public Class<Integer> getInputType() {
            return Integer.class;
        }

        @Override
        public Wait waitFor(Context context, Integer pageIndex) {
            return Wait.until(pageReady.forOne(pageIndex.toString()));
        }

        @Override
        public StepDecision execute(Context context, Integer pageIndex) {
            PageReady staged = pageReady.getConditionResults(context, pageIndex.toString()).get(0);
            if (staged.endOfExport()) {
                if (staged.failure() != null) {
                    return StepDecision.forceFail(staged.failure());
                }
                Counts totals = new Counts(recordsRead.get(context), recordsWritten.get(context));
                if (totals.recordsRead() != totals.recordsWritten()) {
                    return StepDecision.forceFail("Export drained with mismatched record counts");
                }
                return StepDecision.gracefulComplete(totals);
            }
            if (staged.recordCount() == 0) {
                return StepDecision.goTo(AwaitPage.class, pageIndex + 1);
            }
            return StepDecision.goTo(WriteRecord.class, new WritePosition(pageIndex, 0, staged.recordCount()));
        }
    }

    // dex:group group-id:write group-label:"Write catalog"
    // dex:explanation text:"Write one record, checkpoint its acknowledgement, and advance in export order."
    final class WriteRecord implements Step<WritePosition> {
        @Override
        public Class<WritePosition> getInputType() {
            return WritePosition.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(20))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(8).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, WritePosition position) {
            try {
                var page = spool.get(context.getRunId(), position.pageIndex());
                var record = page.records().get(position.recordIndex());
                services.writeRecord(migration.get(context).branchId(), record);
            } catch (IOException failure) {
                throw new UncheckedIOException(failure);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Catalog write interrupted", interrupted);
            }

            recordsWritten.set(context, recordsWritten.get(context) + 1);
            int nextRecord = position.recordIndex() + 1;
            if (nextRecord < position.recordCount()) {
                return StepDecision.goTo(WriteRecord.class,
                        new WritePosition(position.pageIndex(), nextRecord, position.recordCount()));
            }
            return StepDecision.goTo(AwaitPage.class, position.pageIndex() + 1);
        }
    }
}
