package com.hotel.rooms;

import io.superdurable.dex.*;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;

/**
 * One durable record per room. Flow ID = hotelCode.roomNumber. It stays open for the life of the
 * room: changes arrive through the typed RPC, and every committed change raises {@code revision}.
 * Every Attribute is projected to PostgreSQL table room_states (Attribute Store sync).
 */
public class RoomFlow implements Flow<RegisterRoomRequest> {
    /** Name of the configured Attribute Store (see config/attribute-store.yaml). */
    public static final String ATTRIBUTE_STORE = "room_states";

    // Attribute names are durable and are also the room_states column names (snake_case).
    public final Attribute<String> status = Attribute.define("status", String.class).syncToAttributeStore();
    public final Attribute<String> rateClass = Attribute.define("rate_class", String.class).syncToAttributeStore();
    public final Attribute<String> housekeepingNotes =
            Attribute.define("housekeeping_notes", String.class).syncToAttributeStore();
    public final Attribute<String> lastCleanedAt =
            Attribute.define("last_cleaned_at", String.class).syncToAttributeStore();
    public final Attribute<String> keyCardResult =
            Attribute.define("key_card_result", String.class).syncToAttributeStore();
    /** Raised by every committed change; guards concurrent edits and drives the front-desk wait. */
    public final Attribute<Long> revision = Attribute.define("revision", Long.class).syncToAttributeStore();

    private final KeyCardService keyCards;
    private final SetUpKeyCards setUpKeyCards = new SetUpKeyCards();
    private final RecordKeyCardResult recordKeyCardResult = new RecordKeyCardResult();
    private final RecordKeyCardFailure recordKeyCardFailure = new RecordKeyCardFailure();

    public RoomFlow(KeyCardService keyCards) {
        this.keyCards = keyCards;
    }

    @Override
    public StepList<RegisterRoomRequest> getSteps() {
        return StepList.startStep(setUpKeyCards).otherSteps(recordKeyCardResult, recordKeyCardFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, rateClass, housekeepingNotes, lastCleanedAt, keyCardResult, revision);
    }

    /** Applies a change if the caller saw the current revision. Never overwrites silently. */
    @RPC(lockAttributes = {"revision"})
    public RPCResult<RoomChangeResult> applyRoomChange(Context context, RoomChange change) {
        long current = revision.get(context) == null ? 0L : revision.get(context);
        if (change.expectedRevision() == null || change.expectedRevision() != current) {
            return RPCResult.of(new RoomChangeResult(
                    RoomChangeResult.STALE_REVISION, current, "room changed since it was read; try again"));
        }
        RoomStatus newStatus;
        try {
            newStatus = change.status() == null ? null : RoomStatus.parse(change.status());
            if (change.rateClass() != null && change.rateClass().isBlank()) {
                throw new IllegalArgumentException("rateClass must not be blank");
            }
            if (change.lastCleanedAt() != null) {
                Instant.parse(change.lastCleanedAt());
            }
            if (newStatus == RoomStatus.CLEAN_VACANT && change.lastCleanedAt() == null) {
                throw new IllegalArgumentException("lastCleanedAt is required when the room becomes clean");
            }
            if (newStatus == null && change.rateClass() == null && change.housekeepingNotes() == null
                    && change.lastCleanedAt() == null) {
                throw new IllegalArgumentException("the change contains nothing to apply");
            }
        } catch (IllegalArgumentException | DateTimeParseException invalid) {
            return RPCResult.of(new RoomChangeResult(RoomChangeResult.INVALID, current, invalid.getMessage()));
        }
        if (newStatus != null) {
            status.set(context, newStatus.name());
        }
        if (change.rateClass() != null) {
            rateClass.set(context, change.rateClass().trim());
        }
        if (change.housekeepingNotes() != null) {
            housekeepingNotes.set(context, change.housekeepingNotes());
        }
        if (change.lastCleanedAt() != null) {
            lastCleanedAt.set(context, change.lastCleanedAt());
        }
        long next = current + 1;
        revision.set(context, next);
        return RPCResult.of(new RoomChangeResult(RoomChangeResult.APPLIED, next, "applied"));
    }

    private void recordKeyCards(Context context, String result) {
        keyCardResult.set(context, result);
        Long current = revision.get(context);
        revision.set(context, (current == null ? 0L : current) + 1);
    }

    /** Sets up key cards. Takes minutes, so it runs after the registration request has returned. */
    final class SetUpKeyCards implements Step<RegisterRoomRequest> {
        @Override
        public Class<RegisterRoomRequest> getInputType() {
            return RegisterRoomRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(30))
                    .heartbeatTimeout(Duration.ofMinutes(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).build())
                    .onExecuteFailureProceedTo(RecordKeyCardFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, RegisterRoomRequest room) {
            // The Flow ID is the idempotency key, so a retried attempt never sets up cards twice.
            String result = keyCards.provisionRoom(
                    context.getFlowId() + "-key-cards", room.hotelCode(), room.roomNumber());
            return StepDecision.goTo(RecordKeyCardResult.class, new KeyCardResult(result));
        }
    }

    /** Short locked commit, so the long call above never holds the revision lock. */
    final class RecordKeyCardResult implements Step<KeyCardResult> {
        @Override
        public Class<KeyCardResult> getInputType() {
            return KeyCardResult.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision)).build();
        }

        @Override
        public StepDecision execute(Context context, KeyCardResult result) {
            recordKeyCards(context, result.result());
            return StepDecision.deadEnd(); // the room's record stays open for changes
        }
    }

    final class RecordKeyCardFailure implements Step<RegisterRoomRequest> {
        @Override
        public Class<RegisterRoomRequest> getInputType() {
            return RegisterRoomRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision)).build();
        }

        @Override
        public StepDecision execute(Context context, RegisterRoomRequest room) {
            recordKeyCards(context, "FAILED: " + context.getRecoveryError().getErrorType());
            return StepDecision.deadEnd();
        }
    }
}
