package com.hotel.rooms;

import io.superdurable.dex.*;
import java.time.Duration;
import java.time.Instant;

/**
 * One long-lived Flow per room. Flow ID: room-{hotelCode}-{roomNumber}. The Flow is the only
 * writer of the room's state; the synced Attributes are projected to table room_states.
 */
public class RoomFlow implements Flow<RoomRegistration> {
    public static final int MAX_NOTES = 2000;
    public static final String ATTRIBUTE_STORE = "room_states";

    // Attribute names equal the room_states column names.
    public final Attribute<String> status = Attribute.define("status", String.class).syncToAttributeStore();
    public final Attribute<String> rateClass = Attribute.define("rate_class", String.class).syncToAttributeStore();
    public final Attribute<String> housekeepingNotes =
            Attribute.define("housekeeping_notes", String.class).syncToAttributeStore();
    public final Attribute<String> lastCleanedAt =
            Attribute.define("last_cleaned_at", String.class).syncToAttributeStore();
    public final Attribute<String> keycardResult =
            Attribute.define("keycard_result", String.class).syncToAttributeStore();
    /** Bumped on every change; the optimistic-concurrency token, lock, and watch watermark. */
    public final Attribute<Long> revision = Attribute.define("revision", Long.class).syncToAttributeStore();

    private final KeyCardService keyCards;
    private final SetUpKeyCards setUpKeyCards = new SetUpKeyCards();
    private final RecordKeyCardFailure recordKeyCardFailure = new RecordKeyCardFailure();

    public RoomFlow(KeyCardService keyCards) {
        this.keyCards = keyCards;
    }

    public static String flowId(String hotelCode, String roomNumber) {
        return "room-" + hotelCode + "-" + roomNumber;
    }

    /** Start options for registering a room; initial state commits atomically with the start. */
    public StartFlowOptions startOptions(RoomRegistration reg, String requestId) {
        return StartFlowOptions.newBuilder()
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .configOverride(FlowConfig.newBuilder().attributeStoreNames(ATTRIBUTE_STORE).build())
                .addAttribute(status, RoomStatus.CLEAN_VACANT.name())
                .addAttribute(rateClass, reg.rateClass())
                .addAttribute(housekeepingNotes, reg.housekeepingNotes())
                .addAttribute(revision, 1L)
                .build();
    }

    @Override
    public StepList<RoomRegistration> getSteps() {
        return StepList.startStep(setUpKeyCards).otherSteps(recordKeyCardFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, rateClass, housekeepingNotes, lastCleanedAt, keycardResult, revision);
    }

    private void bumpRevision(Context context) {
        Long current = revision.get(context);
        revision.set(context, (current == null ? 0L : current) + 1L);
    }

    /** Slow key-card setup, after the room record is already saved. */
    final class SetUpKeyCards implements Step<RoomRegistration> {
        @Override
        public Class<RoomRegistration> getInputType() {
            return RoomRegistration.class;
        }

        @Override
        public StepDecision execute(Context context, RoomRegistration reg) {
            String result = keyCards.provision(context.getFlowId() + "-keycards", reg.hotelCode(), reg.roomNumber());
            keycardResult.set(context, result);
            bumpRevision(context);
            return StepDecision.deadEnd(); // room stays open for RPCs
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(10))
                    .heartbeatTimeout(Duration.ofMinutes(11))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(3)
                            .totalDuration(Duration.ofMinutes(40))
                            .build())
                    .addExecuteLock(AttributeLock.of(revision))
                    .onExecuteFailureProceedTo(RecordKeyCardFailure.class)
                    .build();
        }
    }

    final class RecordKeyCardFailure implements Step<RoomRegistration> {
        @Override
        public Class<RoomRegistration> getInputType() {
            return RoomRegistration.class;
        }

        @Override
        public StepDecision execute(Context context, RoomRegistration reg) {
            keycardResult.set(context, "FAILED: " + context.getRecoveryError().getErrorType());
            bumpRevision(context);
            return StepDecision.deadEnd();
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision)).build();
        }
    }

    /**
     * Applies one change. The revision lock makes concurrent calls fail fast
     * (RpcLockConflictException); the revision check rejects changes made from an outdated view.
     * Nothing is ever overwritten silently.
     */
    @RPC(lockAttributes = {"revision"})
    public RPCResult<ChangeResult> changeRoom(Context context, RoomChange change) {
        long current = revision.get(context);
        if (change.expectedRevision() != current) {
            return RPCResult.of(new ChangeResult(ChangeResult.Outcome.STALE, current, "room changed; reload and retry"));
        }
        if (change.status() == null
                && change.rateClass() == null
                && change.housekeepingNotes() == null) {
            return rejected(current, "nothing to change");
        }
        if (change.rateClass() != null && change.rateClass().isBlank()) {
            return rejected(current, "rateClass must not be blank");
        }
        if (change.housekeepingNotes() != null && change.housekeepingNotes().length() > MAX_NOTES) {
            return rejected(current, "housekeepingNotes too long");
        }
        if (change.status() != null) {
            RoomStatus from = RoomStatus.valueOf(status.get(context));
            if (from != change.status()) {
                if (!from.allowedNext().contains(change.status())) {
                    return rejected(current, "cannot go from " + from + " to " + change.status());
                }
                if (change.status() == RoomStatus.CLEAN_VACANT) {
                    try {
                        Instant.parse(change.cleanedAt());
                    } catch (RuntimeException e) {
                        return rejected(current, "cleanedAt (RFC 3339) is required when marking clean");
                    }
                    lastCleanedAt.set(context, change.cleanedAt());
                }
                status.set(context, change.status().name());
            }
        }
        if (change.rateClass() != null) {
            rateClass.set(context, change.rateClass());
        }
        if (change.housekeepingNotes() != null) {
            housekeepingNotes.set(context, change.housekeepingNotes());
        }
        long next = current + 1;
        revision.set(context, next);
        return RPCResult.of(new ChangeResult(ChangeResult.Outcome.APPLIED, next, null));
    }

    private static RPCResult<ChangeResult> rejected(long revision, String message) {
        return RPCResult.of(new ChangeResult(ChangeResult.Outcome.REJECTED, revision, message));
    }
}
