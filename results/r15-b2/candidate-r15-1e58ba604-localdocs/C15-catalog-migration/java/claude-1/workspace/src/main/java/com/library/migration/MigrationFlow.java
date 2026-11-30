package com.library.migration;

import com.library.migration.CatalogServices.FetchedPage;
import com.library.migration.CatalogServices.PermanentException;
import com.library.migration.Dtos.*;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.time.Duration;
import java.util.List;

/**
 * One migration of one library branch. Two Step chains run in parallel inside one Flow:
 * the reader fetches export pages as fast as it can and publishes each page to the `pages`
 * Channel; the writer takes pages in FIFO order and writes their records one by one to the
 * new catalog. Reading pauses only when the unwritten backlog reaches {@link #MAX_BUFFERED_PAGES}
 * (the Channel and Flow state limits make an unbounded backlog impossible).
 */
public class MigrationFlow implements Flow<MigrationRequest> {
    /** Backlog of read-but-unwritten pages at which the reader waits (Channel limit is 1000 messages, 64 MiB state). */
    static final long MAX_BUFFERED_PAGES = 300;
    /** Records written per Execute, so progress commits often and a retry repeats little. */
    static final int WRITE_CHUNK = 100;

    public final Attribute<Long> migrationNumber = Attribute.define("migration-number", Long.class);
    public final Attribute<String> branchId = Attribute.define("branch-id", String.class);
    public final Attribute<Long> recordsRead = Attribute.define("records-read", Long.class);
    public final Attribute<Long> pagesRead = Attribute.define("pages-read", Long.class);
    public final Attribute<Boolean> readingFinished = Attribute.define("reading-finished", Boolean.class);
    public final Attribute<Long> recordsWritten = Attribute.define("records-written", Long.class);
    public final Attribute<Long> pagesWritten = Attribute.define("pages-written", Long.class);
    public final Attribute<String> failure = Attribute.define("failure", String.class);
    public final Channel<PageBatch> pages = Channel.define("export-pages", PageBatch.class);

    private final CatalogServices services;
    private final StartMigration startMigration = new StartMigration();
    private final ReadPages readPages = new ReadPages();
    private final AwaitPage awaitPage = new AwaitPage();
    private final WriteRecords writeRecords = new WriteRecords();

    public MigrationFlow(CatalogServices services) {
        this.services = services;
    }

    @Override
    public StepList<MigrationRequest> getSteps() {
        return StepList.startStep(startMigration).otherSteps(readPages, awaitPage, writeRecords);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(migrationNumber, branchId, recordsRead, pagesRead, readingFinished,
                recordsWritten, pagesWritten, failure, pages);
    }

    private static long orZero(Long v) { return v == null ? 0L : v; }

    // dex:group group-id:start group-label:"Start"
    // dex:explanation text:"Record the branch and start reading and writing in parallel."
    final class StartMigration implements Step<MigrationRequest> {
        @Override
        public Class<MigrationRequest> getInputType() { return MigrationRequest.class; }

        @Override
        @SuppressWarnings("unchecked")
        public StepDecision execute(Context context, MigrationRequest input) {
            migrationNumber.set(context, input.migrationNumber());
            branchId.set(context, input.branchId());
            recordsRead.set(context, 0L);
            pagesRead.set(context, 0L);
            readingFinished.set(context, false);
            recordsWritten.set(context, 0L);
            pagesWritten.set(context, 0L);
            return StepDecision.goToMany(
                    StepMovement.of(ReadPages.class, new ReadWork(input.branchId(), null, 0L)),
                    StepMovement.of(AwaitPage.class, null));
        }
    }

    // dex:group group-id:read group-label:"Read"
    // dex:explanation text:"Read one export page from the old catalog and queue it for writing."
    final class ReadPages implements Step<ReadWork> {
        @Override
        public Class<ReadWork> getInputType() { return ReadWork.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(10))
                    .heartbeatTimeout(Duration.ofMinutes(10))
                    .executeRetry(RetryPolicy.newBuilder().totalDuration(Duration.ofHours(24)).build())
                    .build();
        }

        private boolean backlogFull(Context context) {
            return orZero(pagesRead.get(context)) - orZero(pagesWritten.get(context)) >= MAX_BUFFERED_PAGES;
        }

        @Override
        public Wait waitFor(Context context, ReadWork work) {
            // Back pressure: wait out a full backlog on a durable Timer, otherwise read at once.
            return backlogFull(context)
                    ? Wait.until(Timer.byDuration(Duration.ofSeconds(2)))
                    : Wait.skipImmediately();
        }

        @Override
        public StepDecision execute(Context context, ReadWork work) {
            if (backlogFull(context)) {
                return StepDecision.goTo(ReadPages.class, work);
            }
            FetchedPage fetched;
            try {
                fetched = services.fetchPage(work.branchId(), work.cursor());
            } catch (PermanentException e) {
                failure.set(context, e.getMessage());
                return StepDecision.forceFail(e.getMessage());
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd(); // canceled
            } catch (IOException e) {
                throw new IllegalStateException(e); // transient: Dex retries this Execute
            }
            boolean last = fetched.nextCursor() == null;
            pages.publish(context, new PageBatch(work.branchId(), work.pageIndex(), last, fetched.records()));
            recordsRead.set(context, orZero(recordsRead.get(context)) + fetched.records().size());
            pagesRead.set(context, work.pageIndex() + 1);
            if (last) {
                readingFinished.set(context, true);
                return StepDecision.deadEnd();
            }
            return StepDecision.goTo(ReadPages.class,
                    new ReadWork(work.branchId(), fetched.nextCursor(), work.pageIndex() + 1));
        }
    }

    // dex:group group-id:write group-label:"Write"
    // dex:explanation text:"Take the next export page in order."
    final class AwaitPage implements Step<Void> {
        @Override
        public Class<Void> getInputType() { return Void.class; }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.until(pages.forOne());
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            PageBatch page = pages.getConditionResults(context).get(0);
            return StepDecision.goTo(WriteRecords.class,
                    new WriteWork(page.branchId(), page.pageIndex(), page.last(), page.records()));
        }
    }

    // dex:group group-id:write group-label:"Write"
    // dex:explanation text:"Write the next records of a page to the new catalog, strictly in order."
    final class WriteRecords implements Step<WriteWork> {
        @Override
        public Class<WriteWork> getInputType() { return WriteWork.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(30))
                    .heartbeatTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder().totalDuration(Duration.ofHours(24)).build())
                    .build();
        }

        @Override
        @SuppressWarnings("unchecked")
        public StepDecision execute(Context context, WriteWork work) {
            List<CatalogRecord> all = work.remaining();
            int n = Math.min(WRITE_CHUNK, all.size());
            try {
                for (int i = 0; i < n; i++) {
                    if (context.isCancellationRequested()) {
                        return StepDecision.deadEnd();
                    }
                    // Keyed by record number: a repeated write (retry, crash) is ignored by the new catalog.
                    services.writeRecord(work.branchId(), all.get(i));
                    context.recordHeartbeat(i);
                }
            } catch (PermanentException e) {
                failure.set(context, e.getMessage());
                return StepDecision.forceFail(e.getMessage());
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            } catch (IOException e) {
                throw new IllegalStateException(e);
            }
            long written = orZero(recordsWritten.get(context)) + n;
            recordsWritten.set(context, written);
            if (n < all.size()) {
                return StepDecision.goTo(WriteRecords.class, new WriteWork(
                        work.branchId(), work.pageIndex(), work.last(), all.subList(n, all.size())));
            }
            pagesWritten.set(context, work.pageIndex() + 1);
            if (!work.last()) {
                return StepDecision.goTo(AwaitPage.class, null);
            }
            // The last page was queued in the same commit that made `recordsRead` final.
            long read = orZero(recordsRead.get(context));
            if (read != written) {
                String reason = "read " + read + " records but wrote " + written;
                failure.set(context, reason);
                return StepDecision.forceFail(reason);
            }
            return StepDecision.forceComplete(new MigrationReport(orZero(migrationNumber.get(context)), work.branchId(), read, written));
        }
    }
}
