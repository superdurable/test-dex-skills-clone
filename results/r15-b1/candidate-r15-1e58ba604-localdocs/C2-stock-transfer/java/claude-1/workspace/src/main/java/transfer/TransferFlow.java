package transfer;

import io.superdurable.dex.*;
import java.time.Duration;

/**
 * One Flow per transfer; Flow ID = transfer ID.
 * Stages: dispatch note, remove units, arrival note, add units, each retried for up to 1 hour.
 * On exhaustion every stage is reversed (reversals retried for up to 1 day). All operations use
 * references derived from the transfer ID, so repeats are never applied twice.
 */
public class TransferFlow implements Flow<TransferRequest> {
    public static final String IN_PROGRESS = "IN_PROGRESS", COMPLETED = "COMPLETED",
            REFUSED = "REFUSED", FAILED = "FAILED";

    public final Attribute<String> status = Attribute.define("transfer-status", String.class);
    public final Attribute<String> stage = Attribute.define("transfer-stage", String.class);
    public final Attribute<String> detail = Attribute.define("transfer-detail", String.class);

    private final WarehouseApi api;
    private final CheckStock checkStock = new CheckStock();
    private final WriteDispatchNote dispatch = new WriteDispatchNote();
    private final RemoveUnits remove = new RemoveUnits();
    private final WriteArrivalNote arrival = new WriteArrivalNote();
    private final AddUnits add = new AddUnits();
    private final BeginRollback beginRollback = new BeginRollback();
    private final Rollback rollback = new Rollback();
    private final FailNoChange failNoChange = new FailNoChange();
    private final FailRollbackIncomplete rollbackIncomplete = new FailRollbackIncomplete();

    public TransferFlow(WarehouseApi api) {
        this.api = api;
    }

    @Override
    public StepList<TransferRequest> getSteps() {
        return StepList.startStep(checkStock).otherSteps(dispatch, remove, arrival, add, beginRollback,
                rollback, failNoChange, rollbackIncomplete);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, stage, detail);
    }

    static String ref(TransferRequest t, String what) {
        return t.transferId() + ":" + what;
    }

    private static RetryPolicy forOneHour() {
        return RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(1))
                .maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofSeconds(Long.parseLong(
                        System.getenv().getOrDefault("STAGE_RETRY_SECONDS", "3600")))).build();
    }

    private abstract static class Base implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        abstract StepDecision run(Context c, TransferRequest t) throws Exception;

        @Override
        public final StepDecision execute(Context c, TransferRequest t) {
            try {
                return run(c, t);
            } catch (RuntimeException e) {
                throw e;
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }
    }

    private StepOptions stageOptions(Class<? extends Step<TransferRequest>> onFailure) {
        return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(60))
                .executeRetry(forOneHour()).onExecuteFailureProceedTo(onFailure).build();
    }

    final class CheckStock extends Base {
        @Override
        public StepOptions getStepOptions() {
            return stageOptions(FailNoChange.class);
        }

                StepDecision run(Context c, TransferRequest t) throws Exception {
            if (t.quantity() == null || t.quantity() <= 0 || t.product() == null || t.source() == null
                    || t.destination() == null || t.source().equals(t.destination())) {
                status.set(c, REFUSED);
                detail.set(c, "invalid transfer request");
                return StepDecision.forceComplete(REFUSED);
            }
            long units = api.stock(t.source(), t.product());
            if (units < t.quantity()) {
                status.set(c, REFUSED);
                stage.set(c, "stock-check");
                detail.set(c, "source holds " + units + " units, " + t.quantity() + " requested");
                return StepDecision.forceComplete(REFUSED);
            }
            stage.set(c, "stock-checked");
            return StepDecision.goTo(WriteDispatchNote.class, t);
        }
    }

    final class WriteDispatchNote extends Base {
        @Override
        public StepOptions getStepOptions() {
            return stageOptions(BeginRollback.class);
        }

                StepDecision run(Context c, TransferRequest t) throws Exception {
            api.ledgerNote(ref(t, "dispatch"), t.transferId(), t.source(), "dispatch", t.product(),
                    t.quantity(), t.note());
            stage.set(c, "dispatch-note-written");
            return StepDecision.goTo(RemoveUnits.class, t);
        }
    }

    final class RemoveUnits extends Base {
        @Override
        public StepOptions getStepOptions() {
            return stageOptions(BeginRollback.class);
        }

                StepDecision run(Context c, TransferRequest t) throws Exception {
            api.removeUnits(ref(t, "remove"), t.transferId(), t.source(), t.product(), t.quantity());
            stage.set(c, "units-removed");
            return StepDecision.goTo(WriteArrivalNote.class, t);
        }
    }

    final class WriteArrivalNote extends Base {
        @Override
        public StepOptions getStepOptions() {
            return stageOptions(BeginRollback.class);
        }

                StepDecision run(Context c, TransferRequest t) throws Exception {
            api.ledgerNote(ref(t, "arrival"), t.transferId(), t.destination(), "arrival", t.product(),
                    t.quantity(), t.note());
            stage.set(c, "arrival-note-written");
            return StepDecision.goTo(AddUnits.class, t);
        }
    }

    final class AddUnits extends Base {
        @Override
        public StepOptions getStepOptions() {
            return stageOptions(BeginRollback.class);
        }

                StepDecision run(Context c, TransferRequest t) throws Exception {
            api.addUnits(ref(t, "add"), t.transferId(), t.destination(), t.product(), t.quantity());
            stage.set(c, "units-added");
            status.set(c, COMPLETED);
            return StepDecision.forceComplete(COMPLETED);
        }
    }

    final class BeginRollback extends Base {
        @Override
        StepDecision run(Context c, TransferRequest t) {
            stage.set(c, "rolling-back");
            detail.set(c, "a stage failed after retrying for 1 hour; reversing completed stages");
            return StepDecision.goTo(Rollback.class, t);
        }
    }

    /** Reverses all four stages, newest first. Reversing a never-applied stage changes nothing. */
    final class Rollback extends Base {
        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofMinutes(5))
                    .executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(1))
                            .maximumInterval(Duration.ofMinutes(1)).totalDuration(Duration.ofDays(1)).build())
                    .onExecuteFailureProceedTo(FailRollbackIncomplete.class).build();
        }

                StepDecision run(Context c, TransferRequest t) throws Exception {
            for (String what : new String[]{"add", "arrival", "remove", "dispatch"}) {
                api.reverse(ref(t, "reverse-" + what), ref(t, what), t.transferId());
            }
            status.set(c, FAILED);
            stage.set(c, "rolled-back");
            detail.set(c, "transfer failed; stock and ledgers restored");
            return StepDecision.forceFail("transfer failed and was reversed");
        }
    }

    final class FailNoChange extends Base {
        @Override
        StepDecision run(Context c, TransferRequest t) {
            status.set(c, FAILED);
            stage.set(c, "stock-check");
            detail.set(c, "warehouse system unavailable; nothing was changed");
            return StepDecision.forceFail("stock check failed");
        }
    }

    final class FailRollbackIncomplete extends Base {
        @Override
        StepDecision run(Context c, TransferRequest t) {
            status.set(c, FAILED);
            stage.set(c, "rollback-incomplete");
            detail.set(c, "reversal still failing after 1 day; manual reconciliation needed");
            return StepDecision.forceFail("rollback incomplete");
        }
    }

    @RPC
    public RPCResult<TransferView> getTransfer(Context c) {
        return RPCResult.of(new TransferView(c.getFlowId(), status.get(c), stage.get(c), detail.get(c)));
    }
}
