package library;

import io.superdurable.dex.*;
import java.time.Duration;

public class MigrationFlow implements Flow<MigrationFlow.Request> {
    public record Request(String migrationNumber, String branch) {}
    public record CatalogRecord(long number, String content) {}
    public record Page(CatalogRecord[] records, boolean last) {}
    public record Cursor(Request request, int page) {}
    public record WriteCursor(int index) {}
    public record Result(long read, long written) {}

    public final Attribute<Long> read = Attribute.define("records-read", Long.class);
    public final Attribute<Long> written = Attribute.define("records-written", Long.class);
    public final Attribute<String> branch = Attribute.define("branch", String.class);
    public final Attribute<Page> currentPage = Attribute.define("current-page", Page.class);
    public final Channel<Page> pages = Channel.define("export-pages", Page.class);
    private final BeginMigration begin = new BeginMigration();
    private final ReadPage reader = new ReadPage();
    private final AwaitPage await = new AwaitPage();
    private final WriteRecord writer = new WriteRecord();

    @Override public StepList<Request> getSteps() {
        return StepList.startStep(begin).otherSteps(reader, await, writer);
    }
    @Override public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(read, written, branch, currentPage, pages);
    }

    // dex:group group-id:migration group-label:"Migration"
    // dex:explanation text:"Start the export reader and ordered catalog writer together."
    final class BeginMigration implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context ctx, Request request) {
            if (request == null || request.migrationNumber() == null || request.migrationNumber().isBlank() || request.branch() == null || request.branch().isBlank())
                return StepDecision.forceFail("Migration number and branch are required");
            branch.set(ctx, request.branch()); read.set(ctx, 0L); written.set(ctx, 0L);
            return StepDecision.goToMany(StepMovement.of(ReadPage.class, new Cursor(request, 0)), StepMovement.of(AwaitPage.class, null));
        }
    }
    // dex:group group-id:export group-label:"Export"
    // dex:explanation text:"Read one export page and enqueue it before fetching the next."
    final class ReadPage implements Step<Cursor> {
        public Class<Cursor> getInputType() { return Cursor.class; }
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(70)).heartbeatTimeout(Duration.ofSeconds(70))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).totalDuration(Duration.ofMinutes(7)).build()).build();
        }
        public StepDecision execute(Context ctx, Cursor cursor) {
            Page page = FixedServices.fetchPage(cursor.request().branch(), cursor.page());
            long total = read.get(ctx) + page.records().length;
            if (page.records().length > 500 || total > 2_000_000L || (!page.last() && page.records().length == 0))
                return StepDecision.forceFail("Invalid export page or record limit exceeded");
            pages.publish(ctx, page); read.set(ctx, total);
            if (page.last()) return StepDecision.deadEnd();
            return StepDecision.goTo(ReadPage.class, new Cursor(cursor.request(), cursor.page() + 1));
        }
    }
    // dex:group group-id:import group-label:"Import"
    // dex:explanation text:"Consume exactly one page in export order."
    final class AwaitPage implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public Wait waitFor(Context ctx, Void unused) { return Wait.until(pages.forOne()); }
        public StepDecision execute(Context ctx, Void unused) {
            Page page = pages.getConditionResults(ctx).get(0);
            if (page.records().length == 0) return StepDecision.gracefulComplete(new Result(read.get(ctx), written.get(ctx)));
            currentPage.set(ctx, page);
            return StepDecision.goTo(WriteRecord.class, new WriteCursor(0));
        }
    }
    // dex:group group-id:import group-label:"Import"
    // dex:explanation text:"Write one record idempotently and advance only after success."
    final class WriteRecord implements Step<WriteCursor> {
        public Class<WriteCursor> getInputType() { return WriteCursor.class; }
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).totalDuration(Duration.ofMinutes(3)).build()).build();
        }
        public StepDecision execute(Context ctx, WriteCursor cursor) {
            Page page = currentPage.get(ctx);
            CatalogRecord record = page.records()[cursor.index()];
            FixedServices.writeRecord(branch.get(ctx), record);
            long count = written.get(ctx) + 1; written.set(ctx, count);
            int next = cursor.index() + 1;
            if (next < page.records().length) return StepDecision.goTo(WriteRecord.class, new WriteCursor(next));
            if (page.last()) {
                currentPage.delete(ctx);
                return StepDecision.gracefulComplete(new Result(read.get(ctx), count));
            }
            currentPage.delete(ctx);
            return StepDecision.goTo(AwaitPage.class, null);
        }
    }
}
