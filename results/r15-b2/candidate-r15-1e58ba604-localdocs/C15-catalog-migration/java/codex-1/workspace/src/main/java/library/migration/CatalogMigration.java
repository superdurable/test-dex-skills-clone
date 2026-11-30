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
import java.time.Duration;
import java.util.concurrent.CancellationException;

public final class CatalogMigration implements Flow<CatalogMigration.Request> {
    private static final int MAX_RECORDS = 2_000_000;
    private static final int PAGES_PER_QUEUE = 500;
    private static final int WRITE_BATCH = 20;

    private static final StepOptions READ_OPTIONS = ioOptions(90);
    private static final StepOptions WRITE_OPTIONS = ioOptions(240);

    public final Attribute<Request> migration = Attribute.define("migration", Request.class);
    public final Attribute<Integer> recordsRead = Attribute.define("records-read", Integer.class);
    public final Attribute<Integer> recordsWritten = Attribute.define("records-written", Integer.class);
    public final Attribute<Boolean> exportFinished = Attribute.define("export-finished", Boolean.class);
    public final ChannelMap<PageTicket> exportedPages = ChannelMap.define("exported-pages", PageTicket.class);

    private final OpenMigration open = new OpenMigration();
    private final ExportPage export = new ExportPage();
    private final AwaitPage await = new AwaitPage();
    private final WriteRecords write = new WriteRecords();
    private final CatalogServices services;
    private final PageSpool spool;

    CatalogMigration(CatalogServices services, PageSpool spool) {
        this.services = services;
        this.spool = spool;
    }

    @Override
    public StepList<Request> getSteps() {
        return StepList.startStep(open).otherSteps(export, await, write);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(migration, recordsRead, recordsWritten, exportFinished, exportedPages);
    }

    public record Request(String migrationNumber, String branchId) {
        public Request {
            if (migrationNumber == null || migrationNumber.isBlank()) {
                throw new IllegalArgumentException("A migration number is required");
            }
            if (branchId == null || branchId.isBlank() || branchId.equals(".") || branchId.equals("..")) {
                throw new IllegalArgumentException("A branch ID is required");
            }
        }
    }

    public record Report(String migrationNumber, String branchId, int recordsRead, int recordsWritten) {}

    public record ExportPosition(int pageIndex, String cursor) {}
    public record PageTicket(int pageIndex, int size, boolean last) {}
    public record WritePosition(PageTicket page, int offset) {}

    // dex:group group-id:prepare group-label:"Prepare migration"
    // dex:explanation text:"Start the branch export and the ordered catalog writer."
    final class OpenMigration implements Step<Request> {
        @Override
        public Class<Request> getInputType() {
            return Request.class;
        }

        @Override
        public StepDecision execute(Context context, Request request) {
            return StepDecision.goToMany(
                    StepMovement.of(ExportPage.class, new ExportPosition(0, null)),
                    StepMovement.of(AwaitPage.class, 0));
        }
    }

    // dex:group group-id:export group-label:"Export catalog"
    // dex:explanation text:"Save one export page, publish its ticket, and advance the cursor."
    final class ExportPage implements Step<ExportPosition> {
        @Override
        public Class<ExportPosition> getInputType() {
            return ExportPosition.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return READ_OPTIONS;
        }

        @Override
        public StepDecision execute(Context context, ExportPosition position) {
            Request request = migration.get(context);
            CatalogServices.Page page;
            try {
                page = spool.getOrFetch(context.getRunId(), position.pageIndex(),
                        request.branchId(), position.cursor(), services);
            } catch (CatalogServices.PermanentFailure failure) {
                return StepDecision.forceFail(failure.getMessage());
            } catch (IOException failure) {
                throw new UncheckedIOException("Could not save export page " + position.pageIndex(), failure);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new CancellationException("Export interrupted");
            }

            int size = page.records().size();
            int total = recordsRead.get(context) + size;
            if (total > MAX_RECORDS) {
                return StepDecision.forceFail("Branch export exceeded " + MAX_RECORDS + " records");
            }
            boolean last = page.nextCursor() == null;
            recordsRead.set(context, total);
            exportedPages.publish(context, queue(position.pageIndex()), new PageTicket(position.pageIndex(), size, last));
            if (last) {
                exportFinished.set(context, true);
                return StepDecision.deadEnd();
            }
            return StepDecision.goTo(ExportPage.class, new ExportPosition(position.pageIndex() + 1, page.nextCursor()));
        }
    }

    // dex:group group-id:import group-label:"Write catalog"
    // dex:explanation text:"Wait for the next export page in sequence."
    final class AwaitPage implements Step<Integer> {
        @Override
        public Class<Integer> getInputType() {
            return Integer.class;
        }

        @Override
        public Wait waitFor(Context context, Integer pageIndex) {
            return Wait.until(exportedPages.forOne(queue(pageIndex)));
        }

        @Override
        public StepDecision execute(Context context, Integer pageIndex) {
            PageTicket ticket = exportedPages.getConditionResults(context, queue(pageIndex)).get(0);
            if (ticket.pageIndex() != pageIndex) {
                return StepDecision.forceFail("Expected export page " + pageIndex + ", received " + ticket.pageIndex());
            }
            return StepDecision.goTo(WriteRecords.class, new WritePosition(ticket, 0));
        }
    }

    // dex:group group-id:import group-label:"Write catalog"
    // dex:explanation text:"Write the current batch in export order and checkpoint acknowledged records."
    final class WriteRecords implements Step<WritePosition> {
        @Override
        public Class<WritePosition> getInputType() {
            return WritePosition.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return WRITE_OPTIONS;
        }

        @Override
        public StepDecision execute(Context context, WritePosition position) {
            Request request = migration.get(context);
            PageTicket ticket = position.page();
            int end = Math.min(position.offset() + WRITE_BATCH, ticket.size());
            try {
                CatalogServices.Page page = spool.read(context.getRunId(), ticket.pageIndex());
                if (!request.branchId().equals(page.branchId()) || page.records().size() != ticket.size()
                        || ticket.last() != (page.nextCursor() == null)) {
                    return StepDecision.forceFail("Spool page does not match export ticket " + ticket.pageIndex());
                }
                for (int i = position.offset(); i < end; i++) {
                    if (context.isCancellationRequested() || Thread.currentThread().isInterrupted()) {
                        throw new CancellationException("Catalog write interrupted");
                    }
                    services.writeRecord(request.branchId(), page.records().get(i));
                }
            } catch (CatalogServices.PermanentFailure failure) {
                return StepDecision.forceFail(failure.getMessage());
            } catch (IOException failure) {
                throw new UncheckedIOException("Could not write export page " + ticket.pageIndex(), failure);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new CancellationException("Catalog write interrupted");
            }

            int total = recordsWritten.get(context) + end - position.offset();
            recordsWritten.set(context, total);
            if (end < ticket.size()) {
                return StepDecision.goTo(WriteRecords.class, new WritePosition(ticket, end));
            }
            if (!ticket.last()) {
                return StepDecision.goTo(AwaitPage.class, ticket.pageIndex() + 1);
            }
            int read = recordsRead.get(context);
            if (total != read || !Boolean.TRUE.equals(exportFinished.get(context))) {
                return StepDecision.forceFail("Export and catalog write counts differ");
            }
            return StepDecision.gracefulComplete(new Report(
                    request.migrationNumber(), request.branchId(), read, total));
        }
    }

    private static String queue(int pageIndex) {
        return Integer.toString(pageIndex / PAGES_PER_QUEUE);
    }

    private static StepOptions ioOptions(int seconds) {
        Duration timeout = Duration.ofSeconds(seconds);
        return StepOptions.newBuilder()
                .executeMethodTimeout(timeout)
                .heartbeatTimeout(timeout)
                .executeDurability(StepDurability.SYNC)
                .executeRetry(RetryPolicy.newBuilder()
                        .initialInterval(Duration.ofSeconds(1))
                        .maximumInterval(Duration.ofSeconds(30))
                        .maximumAttempts(8)
                        .totalDuration(timeout.multipliedBy(8).plusMinutes(4))
                        .build())
                .build();
    }
}
