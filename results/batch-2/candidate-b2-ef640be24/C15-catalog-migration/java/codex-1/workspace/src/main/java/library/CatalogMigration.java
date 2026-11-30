package library;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/** A single migration, with one producer and one strictly sequential consumer. */
public class CatalogMigration implements Flow<CatalogMigration.Request> {
    public record Request(String migrationNumber, String branch) {}
    public record Record(String number, String content) {}
    public record Page(Record[] records, boolean last) {}
    public record ReadCursor(Request request, int page, long count) {}
    public record WriteCursor(Page page, int offset) {}
    public record Result(long read, long written) {}

    public interface OldCatalog { Page fetch(String branch, int page); }
    public interface NewCatalog { void write(String branch, Record record); }
    private final OldCatalog oldCatalog;
    private final NewCatalog newCatalog;
    public final Attribute<String> branch = Attribute.define("branch", String.class);
    public final Attribute<Long> read = Attribute.define("read", Long.class);
    public final Attribute<Long> written = Attribute.define("written", Long.class);
    public final Attribute<String> status = Attribute.define("status", String.class);
    public final Channel<Page> pages = Channel.define("pages", Page.class);
    private final Start start = new Start();
    private final ReadPage readPage = new ReadPage();
    private final TakePage takePage = new TakePage();
    private final WriteRecord writeRecord = new WriteRecord();

    public CatalogMigration(OldCatalog oldCatalog, NewCatalog newCatalog) {
        this.oldCatalog = oldCatalog; this.newCatalog = newCatalog;
    }
    @Override public StepList<Request> getSteps() {
        return StepList.startStep(start).otherSteps(readPage, takePage, writeRecord);
    }
    @Override public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(branch, read, written, status, pages);
    }

    // dex:group group-id:start group-label:"Start"
    // dex:explanation text:"Initialize the migration and start its reader and writer."
    final class Start implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context context, Request request) {
            branch.set(context, request.branch()); read.set(context, 0L); written.set(context, 0L);
            status.set(context, "running");
            return StepDecision.goToMany(StepMovement.of(ReadPage.class, new ReadCursor(request, 0, 0)),
                    StepMovement.of(TakePage.class, null));
        }
    }
    // dex:group group-id:read group-label:"Read"
    // dex:explanation text:"Fetch and queue the next export page."
    final class ReadPage implements Step<ReadCursor> {
        public Class<ReadCursor> getInputType() { return ReadCursor.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofMinutes(2)).heartbeatTimeout(Duration.ofSeconds(90)).build(); }
        public StepDecision execute(Context context, ReadCursor cursor) {
            Page page = oldCatalog.fetch(cursor.request().branch(), cursor.page());
            if (page.records() == null || page.records().length > 500 || cursor.count() + page.records().length > 2_000_000 || (!page.last() && page.records().length == 0))
                return StepDecision.forceFail("Invalid export page or migration exceeds two million records");
            long count = cursor.count() + page.records().length;
            pages.publish(context, page); read.set(context, count);
            if (page.last()) return StepDecision.deadEnd();
            return StepDecision.goTo(ReadPage.class, new ReadCursor(cursor.request(), cursor.page()+1, count));
        }
    }
    // dex:group group-id:write group-label:"Write"
    // dex:explanation text:"Take the next page in export order."
    final class TakePage implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public Wait waitFor(Context context, Void input) { return Wait.until(pages.forOne()); }
        public StepDecision execute(Context context, Void input) {
            Page page = pages.getConditionResults(context).get(0);
            if (page.records().length == 0 && page.last()) {
                status.set(context, "completed");
                return StepDecision.gracefulComplete(new Result(read.get(context), written.get(context)));
            }
            return StepDecision.goTo(WriteRecord.class, new WriteCursor(page, 0));
        }
    }
    // dex:group group-id:write group-label:"Write"
    // dex:explanation text:"Write one record and checkpoint its progress before the next."
    final class WriteRecord implements Step<WriteCursor> {
        public Class<WriteCursor> getInputType() { return WriteCursor.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(30)).build(); }
        public StepDecision execute(Context context, WriteCursor cursor) {
            newCatalog.write(branch.get(context), cursor.page().records()[cursor.offset()]);
            long count = written.get(context) + 1;
            written.set(context, count);
            int next = cursor.offset() + 1;
            if (next < cursor.page().records().length)
                return StepDecision.goTo(WriteRecord.class, new WriteCursor(cursor.page(), next));
            if (cursor.page().last()) {
                status.set(context, "completed");
                return StepDecision.gracefulComplete(new Result(read.get(context), count));
            }
            return StepDecision.goTo(TakePage.class, null);
        }
    }
}
