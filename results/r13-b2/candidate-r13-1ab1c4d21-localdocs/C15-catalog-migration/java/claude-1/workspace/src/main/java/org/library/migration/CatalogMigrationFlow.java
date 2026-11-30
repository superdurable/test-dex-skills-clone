package org.library.migration;

import io.superdurable.dex.*;
import java.io.IOException;
import java.time.Duration;
import java.util.List;
import org.library.migration.Dtos.*;

/**
 * One migration of one library branch. Flow ID = "migration-" + migration number.
 *
 * <p>Two Step chains run side by side in the same Flow:
 * <ul>
 *   <li>the reader walks the export page by page and publishes each page to the {@code pages} Channel;</li>
 *   <li>the writer takes pages in FIFO order and writes their records one at a time, in export order.</li>
 * </ul>
 * Reading never waits for writing, except for a back-pressure limit that keeps the Flow's durable
 * state bounded (an export can hold 2 million records).
 */
public class CatalogMigrationFlow implements Flow<MigrationRequest> {
    /** Reader pauses while this many records are read but not yet written (about 200 pages). */
    static final long MAX_BACKLOG_RECORDS = 100_000;
    /** Records written per writer Step execution; progress is committed after each batch. */
    static final int WRITE_BATCH = 50;

    public final Attribute<Long> recordsRead = Attribute.define("records-read", Long.class);
    public final Attribute<Long> recordsWritten = Attribute.define("records-written", Long.class);
    public final Attribute<Boolean> readingFinished = Attribute.define("reading-finished", Boolean.class);
    public final Channel<Page> pages = Channel.define("export-pages", Page.class);

    private final CatalogServices services;

    private final StartMigration startMigration = new StartMigration();
    private final ReadExportPage readExportPage = new ReadExportPage();
    private final TakeNextPage takeNextPage = new TakeNextPage();
    private final WriteRecords writeRecords = new WriteRecords();

    public CatalogMigrationFlow(CatalogServices services) {
        this.services = services;
    }

    @Override
    public StepList<MigrationRequest> getSteps() {
        return StepList.startStep(startMigration).otherSteps(readExportPage, takeNextPage, writeRecords);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(recordsRead, recordsWritten, readingFinished, pages);
    }

    private static long orZero(Long v) {
        return v == null ? 0L : v;
    }

    // dex:group group-id:start group-label:"Start"
    // dex:explanation text:"Initialise the counters and start reading and writing side by side."
    final class StartMigration implements Step<MigrationRequest> {
        @Override
        public Class<MigrationRequest> getInputType() {
            return MigrationRequest.class;
        }

        @Override
        public StepDecision execute(Context context, MigrationRequest request) {
            recordsRead.set(context, 0L);
            recordsWritten.set(context, 0L);
            readingFinished.set(context, false);
            return StepDecision.goToMany(
                    StepMovement.of(ReadExportPage.class, new ReadCursor(request.branchId(), null)),
                    StepMovement.of(TakeNextPage.class, new BranchRef(request.branchId())));
        }
    }

    // dex:group group-id:read group-label:"Read"
    // dex:explanation text:"Fetch the next export page and hand it to the writer."
    final class ReadExportPage implements Step<ReadCursor> {
        @Override
        public Class<ReadCursor> getInputType() {
            return ReadCursor.class;
        }

        @Override
        public Wait waitFor(Context context, ReadCursor input) {
            if (backlog(context) >= MAX_BACKLOG_RECORDS) {
                return Wait.until(Timer.byDuration(Duration.ofSeconds(5)));
            }
            return Wait.skipImmediately();
        }

        private long backlog(Context context) {
            return orZero(recordsRead.get(context)) - orZero(recordsWritten.get(context));
        }

        @Override
        public StepDecision execute(Context context, ReadCursor input) {
            if (backlog(context) >= MAX_BACKLOG_RECORDS) {
                return StepDecision.goTo(ReadExportPage.class, input); // back pressure: check again later
            }
            CatalogServices.ExportPage page;
            try {
                page = services.fetchPage(input.branchId(), input.cursor());
            } catch (IOException e) {
                throw new IllegalStateException("export fetch failed", e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
            boolean last = page.nextCursor() == null;
            // Published page and the new read count commit together with this Step's decision.
            pages.publish(context, new Page(page.records(), last));
            recordsRead.set(context, orZero(recordsRead.get(context)) + page.records().size());
            if (last) {
                readingFinished.set(context, true);
                return StepDecision.deadEnd();
            }
            return StepDecision.goTo(ReadExportPage.class, new ReadCursor(input.branchId(), page.nextCursor()));
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(5))
                    .heartbeatTimeout(Duration.ofMinutes(5))
                    .executeRetry(RetryPolicy.newBuilder().totalDuration(Duration.ofHours(6)).build())
                    .build();
        }
    }

    // dex:group group-id:write group-label:"Write"
    // dex:explanation text:"Wait for the next page in export order."
    final class TakeNextPage implements Step<BranchRef> {
        @Override
        public Class<BranchRef> getInputType() {
            return BranchRef.class;
        }

        @Override
        public Wait waitFor(Context context, BranchRef input) {
            return Wait.until(pages.forOne());
        }

        @Override
        public StepDecision execute(Context context, BranchRef input) {
            Page page = pages.getConditionResults(context).get(0);
            return StepDecision.goTo(WriteRecords.class, new WriteWork(input.branchId(), page.records(), page.last()));
        }
    }

    // dex:group group-id:write group-label:"Write"
    // dex:explanation text:"Write a batch of records to the new catalog in order, then continue or finish."
    final class WriteRecords implements Step<WriteWork> {
        @Override
        public Class<WriteWork> getInputType() {
            return WriteWork.class;
        }

        @Override
        public StepDecision execute(Context context, WriteWork work) {
            List<CatalogRecord> all = work.records();
            int n = Math.min(WRITE_BATCH, all.size());
            try {
                for (int i = 0; i < n; i++) {
                    if (context.isCancellationRequested()) {
                        return StepDecision.deadEnd();
                    }
                    // Idempotent: keyed by record_number at the new catalog.
                    services.writeRecord(work.branchId(), all.get(i));
                    context.recordHeartbeat(i);
                }
            } catch (IOException e) {
                throw new IllegalStateException("new catalog write failed", e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
            long written = orZero(recordsWritten.get(context)) + n;
            recordsWritten.set(context, written);
            List<CatalogRecord> rest = all.subList(n, all.size());
            if (!rest.isEmpty()) {
                return StepDecision.goTo(WriteRecords.class,
                        new WriteWork(work.branchId(), List.copyOf(rest), work.last()));
            }
            if (!work.last()) {
                return StepDecision.goTo(TakeNextPage.class, new BranchRef(work.branchId()));
            }
            long read = orZero(recordsRead.get(context));
            if (read != written) {
                return StepDecision.forceFail("read " + read + " records but wrote " + written);
            }
            return StepDecision.forceComplete(new Progress(read, written, true));
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(10))
                    .heartbeatTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder().totalDuration(Duration.ofHours(6)).build())
                    .build();
        }
    }
}
