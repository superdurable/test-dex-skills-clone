package purchaseorder;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;

public class PurchaseOrderFlow implements Flow<String> {
    static final Duration RESPONSE_WINDOW = Duration.ofHours(48);

    public enum Status { WAITING, CONFIRMED, DECLINED, CANCELLED }

    public enum ActionResult { APPLIED, RECEIVED, ALREADY_DECIDED, EARLIER_ANSWER, EXPIRED }

    public record Outcome(Status status, String note, String reason, long decidedAtMillis) {}
    public record PendingDecline(String note, long admittedAtMillis) {}
    public record Fulfilment(String status, String number) {}

    public final Attribute<Outcome> outcome = Attribute.define("outcome", Outcome.class);
    public final Attribute<String> orderNumber = Attribute.define("order-number", String.class);
    public final Attribute<PendingDecline> pendingDecline =
            Attribute.define("pending-decline", PendingDecline.class);
    public final Attribute<Fulfilment> fulfilment = Attribute.define("fulfilment", Fulfilment.class);

    private final AwaitDeadline awaitDeadline = new AwaitDeadline();
    private final SettleDecline settleDecline = new SettleDecline();
    private final HandToFulfilment handToFulfilment = new HandToFulfilment();
    private final RecordHandoffFailure recordHandoffFailure = new RecordHandoffFailure();
    private final FulfilmentService service;
    private final Clock clock;

    PurchaseOrderFlow(FulfilmentService service, Clock clock) {
        this.service = service;
        this.clock = clock;
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(outcome, orderNumber, pendingDecline, fulfilment);
    }

    @Override
    public StepList<String> getSteps() {
        return StepList.startStep(awaitDeadline)
                .otherSteps(settleDecline, handToFulfilment, recordHandoffFailure);
    }

    static Instant deadline(Instant startedAt) {
        return startedAt.plus(RESPONSE_WINDOW);
    }

    static String requireNote(String note) {
        if (note == null || note.isBlank() || note.length() > 500) {
            throw new IllegalArgumentException("Provide a note of 1 to 500 characters");
        }
        return note;
    }

    @RPC(lockAttributes = "outcome")
    @SuppressWarnings("unchecked")
    public RPCResult<ActionResult> confirm(Context ctx, String note) {
        requireNote(note);
        Instant admitted = clock.instant();
        ActionResult rejection = rejection(ctx, admitted);
        if (rejection != null) {
            return RPCResult.of(rejection);
        }
        PendingDecline earlier = pendingDecline.get(ctx);
        if (earlier != null && admitted.toEpochMilli() != earlier.admittedAtMillis()) {
            return RPCResult.of(ActionResult.EARLIER_ANSWER);
        }
        pendingDecline.delete(ctx);
        outcome.set(ctx, new Outcome(Status.CONFIRMED, note, "supplier", admitted.toEpochMilli()));
        fulfilment.set(ctx, new Fulfilment("pending", null));
        return RPCResult.of(ActionResult.APPLIED, StepMovement.of(HandToFulfilment.class, orderNumber.get(ctx)))
                .withCancelingSteps(AwaitDeadline.class, SettleDecline.class);
    }

    @RPC(lockAttributes = "outcome")
    @SuppressWarnings("unchecked")
    public RPCResult<ActionResult> decline(Context ctx, String note) {
        requireNote(note);
        Instant admitted = clock.instant();
        ActionResult rejection = rejection(ctx, admitted);
        if (rejection != null) {
            return RPCResult.of(rejection);
        }
        if (pendingDecline.get(ctx) != null) {
            return RPCResult.of(ActionResult.EARLIER_ANSWER);
        }
        pendingDecline.set(ctx, new PendingDecline(note, admitted.toEpochMilli()));
        return RPCResult.of(ActionResult.RECEIVED, StepMovement.of(SettleDecline.class, null))
                .withCancelingSteps(AwaitDeadline.class);
    }

    @RPC(lockAttributes = "outcome")
    @SuppressWarnings("unchecked")
    public RPCResult<ActionResult> cancel(Context ctx) {
        Instant admitted = clock.instant();
        ActionResult rejection = rejection(ctx, admitted);
        if (rejection != null) {
            return RPCResult.of(rejection);
        }
        if (pendingDecline.get(ctx) != null) {
            return RPCResult.of(ActionResult.EARLIER_ANSWER);
        }
        outcome.set(ctx, new Outcome(Status.CANCELLED, null, "buyer", admitted.toEpochMilli()));
        return RPCResult.of(ActionResult.APPLIED).withCancelingSteps(AwaitDeadline.class);
    }

    private ActionResult rejection(Context ctx, Instant admitted) {
        if (outcome.get(ctx) != null) {
            return ActionResult.ALREADY_DECIDED;
        }
        if (!admitted.isBefore(deadline(ctx.getFlowStartedAt()))) {
            return ActionResult.EXPIRED;
        }
        return null;
    }

    private StepOptions decisionOptions() {
        return StepOptions.newBuilder()
                .addExecuteLock(AttributeLock.of(outcome))
                .executeMethodTimeout(Duration.ofSeconds(5))
                .executeRetry(RetryPolicy.newBuilder().totalDuration(Duration.ofSeconds(30)).build())
                .build();
    }

    // dex:group group-id:answer group-label:"Supplier answer"
    // dex:explanation text:"Cancel the purchase order when its reply deadline passes."
    final class AwaitDeadline implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return decisionOptions();
        }

        @Override
        public Wait waitFor(Context ctx, String order) {
            Duration remaining = Duration.between(clock.instant(), deadline(ctx.getFlowStartedAt()));
            long seconds = remaining.isNegative() ? 0 : remaining.toSeconds();
            if (!remaining.isNegative() && remaining.getNano() != 0) {
                seconds++;
            }
            return Wait.until(Timer.byDuration(Duration.ofSeconds(seconds), "supplier-deadline"));
        }

        @Override
        public StepDecision execute(Context ctx, String order) {
            outcome.set(ctx, new Outcome(Status.CANCELLED, null, "deadline",
                    deadline(ctx.getFlowStartedAt()).toEpochMilli()));
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:decline group-label:"Decline"
    // dex:explanation text:"Close the purchase order after allowing an equal-time confirmation to win."
    final class SettleDecline implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return decisionOptions();
        }

        @Override
        public Wait waitFor(Context ctx, Void ignored) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(1), "settle-supplier-decline"));
        }

        @Override
        public StepDecision execute(Context ctx, Void ignored) {
            PendingDecline answer = pendingDecline.get(ctx);
            outcome.set(ctx, new Outcome(Status.DECLINED, answer.note(), "supplier", answer.admittedAtMillis()));
            pendingDecline.delete(ctx);
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:handoff group-label:"Fulfilment"
    // dex:explanation text:"Hand the confirmed purchase order to fulfilment and save its receipt."
    final class HandToFulfilment implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5)
                            .totalDuration(Duration.ofMinutes(2)).build())
                    .onExecuteFailureProceedTo(RecordHandoffFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context ctx, String order) {
            String receipt = service.handOff(order, ctx.getRunId());
            if (receipt == null) {
                fulfilment.set(ctx, new Fulfilment("failed", null));
            } else {
                fulfilment.set(ctx, new Fulfilment("handed_off", receipt));
            }
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:handoff group-label:"Fulfilment"
    // dex:explanation text:"Record that the fulfilment handoff could not be verified."
    final class RecordHandoffFailure implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(Context ctx, String order) {
            fulfilment.set(ctx, new Fulfilment("unverified", null));
            return StepDecision.deadEnd();
        }
    }
}
