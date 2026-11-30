package org.library.migration;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.superdurable.dex.*;
import java.io.IOException;
import java.time.Duration;
import java.util.List;
import org.library.migration.Dtos.*;

/**
 * One migration of one library branch. Flow ID: "migration-" + migration number.
 *
 * Two parallel branches in one Flow:
 *  - reader: ReadPage loops over export pages, parking each page in the "pages" AttributeMap and
 *    announcing it on the "page-ready" Channel. It never waits for the writer, except for back
 *    pressure when the parked pages approach the Flow state budget.
 *  - writer: AwaitPage consumes announcements in FIFO order; WritePage writes the records of a
 *    page one by one, in export order, in chunks so progress commits often.
 * recordsRead / recordsWritten are each owned by exactly one branch (no lost updates).
 */
public class MigrationFlow implements Flow<MigrationRequest> {
    /** Back pressure: parked pages are capped well under the 64 MiB state limit and the 1000 message channel limit. */
    static final long MAX_BUFFERED_BYTES = 24L << 20;
    static final int MAX_BUFFERED_PAGES = 300;
    /** Records written per Execute: bounds the Execute duration and the progress lag. */
    static final int WRITE_CHUNK = 100;

    private static final ObjectMapper JSON = new ObjectMapper();

    public static final String STATUS_RUNNING = "RUNNING";
    public static final String STATUS_COMPLETED = "COMPLETED";

    public final Attribute<String> branchId = Attribute.define("branch-id", String.class);
    public final Attribute<String> status = Attribute.define("migration-status", String.class);
    public final Attribute<Long> recordsRead = Attribute.define("records-read", Long.class);
    public final Attribute<Long> recordsWritten = Attribute.define("records-written", Long.class);
    public final Attribute<Long> pagesRead = Attribute.define("pages-read", Long.class);
    public final Attribute<Long> pagesWritten = Attribute.define("pages-written", Long.class);
    public final Attribute<Long> bytesRead = Attribute.define("bytes-read", Long.class);
    public final Attribute<Long> bytesWritten = Attribute.define("bytes-written", Long.class);
    public final Attribute<Boolean> readingDone = Attribute.define("reading-done", Boolean.class);
    public final AttributeMap<PageData> pages = AttributeMap.define("pages", PageData.class);
    public final Channel<Integer> pageReady = Channel.define("page-ready", Integer.class);
    public final Channel<Integer> pageFreed = Channel.define("page-freed", Integer.class);

    private final CatalogGateway catalog;
    private final StartMigration startMigration = new StartMigration();
    private final ReadPage readPage = new ReadPage();
    private final AwaitPage awaitPage = new AwaitPage();
    private final WritePage writePage = new WritePage();

    public MigrationFlow(CatalogGateway catalog) {
        this.catalog = catalog;
    }

    @Override
    public StepList<MigrationRequest> getSteps() {
        return StepList.startStep(startMigration).otherSteps(readPage, awaitPage, writePage);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(branchId, status, recordsRead, recordsWritten, pagesRead, pagesWritten,
                bytesRead, bytesWritten, readingDone, pages, pageReady, pageFreed);
    }

    static String pageKey(int index) {
        return "p" + index;
    }

    private static long orZero(Long v) {
        return v == null ? 0L : v;
    }

    private static RetryPolicy patientRetry() {
        return RetryPolicy.newBuilder()
                .initialInterval(Duration.ofSeconds(2))
                .maximumInterval(Duration.ofSeconds(60))
                .totalDuration(Duration.ofDays(30))
                .build();
    }

    // dex:group group-id:start group-label:"Start"
    // dex:explanation text:"Record the branch and counters, then start reading and writing in parallel."
    final class StartMigration implements Step<MigrationRequest> {
        @Override
        public Class<MigrationRequest> getInputType() {
            return MigrationRequest.class;
        }

        @Override
        public StepDecision execute(Context context, MigrationRequest input) {
            branchId.set(context, input.branchId());
            status.set(context, STATUS_RUNNING);
            recordsRead.set(context, 0L);
            recordsWritten.set(context, 0L);
            pagesRead.set(context, 0L);
            pagesWritten.set(context, 0L);
            bytesRead.set(context, 0L);
            bytesWritten.set(context, 0L);
            readingDone.set(context, false);
            return StepDecision.goToMany(
                    StepMovement.of(ReadPage.class, new ReadInput(null, 0)),
                    StepMovement.of(AwaitPage.class, (Void) null));
        }
    }

    // dex:group group-id:read group-label:"Read"
    // dex:explanation text:"Fetch the next export page from the old catalog and park it for the writer."
    final class ReadPage implements Step<ReadInput> {
        @Override
        public Class<ReadInput> getInputType() {
            return ReadInput.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(5))
                    .heartbeatTimeout(Duration.ofMinutes(5))
                    .executeRetry(patientRetry())
                    .build();
        }

        @Override
        public Wait waitFor(Context context, ReadInput input) {
            long bufferedBytes = orZero(bytesRead.get(context)) - orZero(bytesWritten.get(context));
            long bufferedPages = orZero(pagesRead.get(context)) - orZero(pagesWritten.get(context));
            if (bufferedBytes >= MAX_BUFFERED_BYTES || bufferedPages >= MAX_BUFFERED_PAGES) {
                // Back pressure: wait until the writer frees a page.
                return Wait.until(pageFreed.atLeast(1));
            }
            // Room available: drain stale "freed" notices so the channel never fills up, without waiting.
            return Wait.until(pageFreed.atMost(MAX_BUFFERED_PAGES));
        }

        @Override
        public StepDecision execute(Context context, ReadInput input) {
            String branch = branchId.get(context);
            CatalogGateway.Page page;
            try {
                page = catalog.fetchPage(branch, input.cursor());
            } catch (IOException e) {
                throw new IllegalStateException("export fetch failed: " + e.getMessage(), e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
            boolean last = page.nextCursor() == null;
            long bytes;
            try {
                bytes = JSON.writeValueAsBytes(page.records()).length;
            } catch (IOException e) {
                throw new IllegalStateException(e);
            }
            pages.set(context, pageKey(input.pageIndex()), new PageData(page.records(), last, bytes));
            recordsRead.set(context, orZero(recordsRead.get(context)) + page.records().size());
            pagesRead.set(context, orZero(pagesRead.get(context)) + 1);
            bytesRead.set(context, orZero(bytesRead.get(context)) + bytes);
            pageReady.publish(context, input.pageIndex());
            if (last) {
                readingDone.set(context, true);
                return StepDecision.deadEnd();
            }
            return StepDecision.goTo(ReadPage.class, new ReadInput(page.nextCursor(), input.pageIndex() + 1));
        }
    }

    // dex:group group-id:write group-label:"Write"
    // dex:explanation text:"Wait for the next parked page, in export order."
    final class AwaitPage implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.until(pageReady.forOne());
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            int index = pageReady.getConditionResults(context).get(0);
            return writeMovement(index, 0);
        }
    }

    private StepDecision writeMovement(int pageIndex, int offset) {
        StepOptions options = StepOptions.newBuilder()
                .addExecuteLoadAttributeMapInstance(pages, pageKey(pageIndex))
                .executeMethodTimeout(Duration.ofMinutes(15))
                .heartbeatTimeout(Duration.ofMinutes(2))
                .executeRetry(patientRetry())
                .build();
        return StepDecision.goToMany(StepMovement.of(WritePage.class, new WriteInput(pageIndex, offset), options));
    }

    // dex:group group-id:write group-label:"Write"
    // dex:explanation text:"Write one chunk of a page to the new catalog, one record per call, in order."
    final class WritePage implements Step<WriteInput> {
        @Override
        public Class<WriteInput> getInputType() {
            return WriteInput.class;
        }

        @Override
        public StepDecision execute(Context context, WriteInput input) {
            String key = pageKey(input.pageIndex());
            PageData page = pages.get(context, key);
            if (page == null) {
                throw new IllegalStateException("page " + key + " missing");
            }
            String branch = branchId.get(context);
            int end = Math.min(input.offset() + WRITE_CHUNK, page.records().size());
            try {
                for (int i = input.offset(); i < end; i++) {
                    if (context.isCancellationRequested()) {
                        return StepDecision.deadEnd();
                    }
                    // Record number is the reference: a repeat after a retry is ignored by the new catalog.
                    catalog.writeRecord(branch, page.records().get(i));
                    context.recordHeartbeat(i);
                }
            } catch (IOException e) {
                throw new IllegalStateException("write failed: " + e.getMessage(), e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
            long written = orZero(recordsWritten.get(context)) + (end - input.offset());
            recordsWritten.set(context, written);
            if (end < page.records().size()) {
                return writeMovement(input.pageIndex(), end);
            }
            pages.delete(context, key);
            pagesWritten.set(context, orZero(pagesWritten.get(context)) + 1);
            bytesWritten.set(context, orZero(bytesWritten.get(context)) + page.bytes());
            pageFreed.publish(context, input.pageIndex());
            if (page.last()) {
                // The last page was read, so every record that was read is now written.
                status.set(context, STATUS_COMPLETED);
                return StepDecision.forceComplete(new Report(orZero(recordsRead.get(context)), written));
            }
            return StepDecision.goTo(AwaitPage.class, (Void) null);
        }
    }
}
