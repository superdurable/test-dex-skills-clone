package example.hotelrooms;

import example.hotelrooms.FakeKeyCardService.KeyCardSetup;
import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RecoveryErrorInfo;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;

import java.time.Duration;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.Set;

/** One long-lived Flow owns each guest room's live state. */
public class HotelRoomFlow implements Flow<HotelRoomFlow.RoomRegistration> {
    /** Server-side Attribute Store that projects rooms to the PostgreSQL table room_states. */
    public static final String ROOM_STATE_STORE = "roomStateStore";

    public static final Set<String> ROOM_STATUSES =
            Set.of("cleanAndVacant", "occupied", "needsCleaning", "outOfOrder");

    // Every Step and RPC that changes the room locks revision and increments it in the same commit.
    public static final Attribute<Long> REVISION = Attribute.define("revision", Long.class);
    public static final Attribute<String> REGISTRATION_NUMBER =
            Attribute.define("registration_number", String.class).syncToAttributeStore();
    public static final Attribute<String> STATUS =
            Attribute.define("status", String.class).syncToAttributeStore();
    public static final Attribute<String> RATE_CLASS =
            Attribute.define("rate_class", String.class).syncToAttributeStore();
    public static final Attribute<String> HOUSEKEEPING_NOTES =
            Attribute.define("housekeeping_notes", String.class).syncToAttributeStore();
    public static final Attribute<String> LAST_CLEANED_AT =
            Attribute.define("last_cleaned_at", String.class).syncToAttributeStore();
    public static final Attribute<KeyCardSetup> KEY_CARD_SETUP =
            Attribute.define("key_card_setup", KeyCardSetup.class).syncToAttributeStore();
    public static final Attribute<String> KEY_CARD_ERROR =
            Attribute.define("key_card_error", String.class).syncToAttributeStore();

    private static final String NOT_SAVED_YET = "the room record is not saved yet";
    private static final Duration KEY_CARD_ATTEMPT_LIMIT = Duration.ofMinutes(15);
    private static final Duration KEY_CARD_RETRY_BUDGET = Duration.ofHours(1);
    // Client timeouts for the blocking fakes, shorter than the attempt limits that cover them.
    private static final Duration KEY_CARD_CALL_TIMEOUT = Duration.ofMinutes(12);
    private static final Duration PROPERTY_SYSTEM_CALL_TIMEOUT = Duration.ofSeconds(30);

    private final FakePropertyManagementSystem propertySystem;
    private final FakeKeyCardService keyCards;
    private final IssueRegistrationNumber issueRegistrationNumber = new IssueRegistrationNumber();
    private final SaveRoomRecord saveRoomRecord = new SaveRoomRecord();
    private final SetUpKeyCards setUpKeyCards = new SetUpKeyCards();
    private final RecordKeyCardResult recordKeyCardResult = new RecordKeyCardResult();
    private final RecordKeyCardFailure recordKeyCardFailure = new RecordKeyCardFailure();

    public HotelRoomFlow(final FakePropertyManagementSystem propertySystem, final FakeKeyCardService keyCards) {
        this.propertySystem = propertySystem;
        this.keyCards = keyCards;
    }

    /** The complete registration details a manager submits for one guest room. */
    public static class RoomRegistration {
        public String hotelCode;
        public String roomNumber;
        /** One of cleanAndVacant, occupied, needsCleaning, outOfOrder. */
        public String status;
        public String rateClass;
        public String housekeepingNotes;
        /** RFC 3339 time the room was last cleaned. */
        public String lastCleanedAt;

        public RoomRegistration() {
        }

        public RoomRegistration(
                final String hotelCode,
                final String roomNumber,
                final String status,
                final String rateClass,
                final String housekeepingNotes,
                final String lastCleanedAt) {
            this.hotelCode = hotelCode;
            this.roomNumber = roomNumber;
            this.status = status;
            this.rateClass = rateClass;
            this.housekeepingNotes = housekeepingNotes;
            this.lastCleanedAt = lastCleanedAt;
        }
    }

    /** A status change from a front-desk or housekeeping device. */
    public static class RoomStatusChange {
        public String status;
        /** RFC 3339 time reported by the housekeeper's device; required for cleanAndVacant. */
        public String cleanedAt;

        public RoomStatusChange() {
        }

        public RoomStatusChange(final String status, final String cleanedAt) {
            this.status = status;
            this.cleanedAt = cleanedAt;
        }
    }

    public static class HousekeepingNotesChange {
        public String housekeepingNotes;

        public HousekeepingNotesChange() {
        }

        public HousekeepingNotesChange(final String housekeepingNotes) {
            this.housekeepingNotes = housekeepingNotes;
        }
    }

    public static class RateClassChange {
        public String rateClass;

        public RateClassChange() {
        }

        public RateClassChange(final String rateClass) {
            this.rateClass = rateClass;
        }
    }

    /** What a screen shows for one room; revision is 0 until the record is saved. */
    public static class RoomState {
        /** Issued by the property management system when the record is saved. */
        public String registrationNumber;
        public String status;
        public String rateClass;
        public String housekeepingNotes;
        public String lastCleanedAt;
        public KeyCardSetup keyCardSetup;
        /** Set when key-card setup failed after its retries. */
        public String keyCardError;
        public long revision;
    }

    public static class RoomChangeOutcome {
        public boolean applied;
        public String reason = "";
        public RoomState room;

        public RoomChangeOutcome() {
        }

        public static RoomChangeOutcome applied(final RoomState room) {
            final RoomChangeOutcome outcome = new RoomChangeOutcome();
            outcome.applied = true;
            outcome.room = room;
            return outcome;
        }

        public static RoomChangeOutcome refused(final String reason) {
            final RoomChangeOutcome outcome = new RoomChangeOutcome();
            outcome.reason = reason;
            return outcome;
        }
    }

    @Override
    public StepList<RoomRegistration> getSteps() {
        return StepList.startStep(issueRegistrationNumber)
                .otherSteps(saveRoomRecord, setUpKeyCards, recordKeyCardResult, recordKeyCardFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(
                REVISION, REGISTRATION_NUMBER, STATUS, RATE_CLASS, HOUSEKEEPING_NOTES, LAST_CLEANED_AT, KEY_CARD_SETUP,
                KEY_CARD_ERROR);
    }

    @RPC(lockAttributes = {"revision"})
    public RPCResult<RoomChangeOutcome> updateRoomStatus(final Context context, final RoomStatusChange change) {
        final long current = currentRevision(context);
        if (current <= 0) {
            return RPCResult.of(RoomChangeOutcome.refused(NOT_SAVED_YET));
        }
        if (change.status == null || !ROOM_STATUSES.contains(change.status)) {
            return RPCResult.of(RoomChangeOutcome.refused("unknown room status " + change.status));
        }
        if (change.status.equals("cleanAndVacant")) {
            if (!isRfc3339(change.cleanedAt)) {
                return RPCResult.of(RoomChangeOutcome.refused("a clean room needs the time it was cleaned"));
            }
            LAST_CLEANED_AT.set(context, change.cleanedAt);
        }
        STATUS.set(context, change.status);
        return RPCResult.of(advanceRevision(context, current));
    }

    @RPC(lockAttributes = {"revision"})
    public RPCResult<RoomChangeOutcome> updateHousekeepingNotes(
            final Context context, final HousekeepingNotesChange change) {
        final long current = currentRevision(context);
        if (current <= 0) {
            return RPCResult.of(RoomChangeOutcome.refused(NOT_SAVED_YET));
        }
        HOUSEKEEPING_NOTES.set(context, change.housekeepingNotes == null ? "" : change.housekeepingNotes);
        return RPCResult.of(advanceRevision(context, current));
    }

    @RPC(lockAttributes = {"revision"})
    public RPCResult<RoomChangeOutcome> updateRateClass(final Context context, final RateClassChange change) {
        final long current = currentRevision(context);
        if (current <= 0) {
            return RPCResult.of(RoomChangeOutcome.refused(NOT_SAVED_YET));
        }
        if (change.rateClass == null || change.rateClass.isBlank()) {
            return RPCResult.of(RoomChangeOutcome.refused("a rate class is required"));
        }
        RATE_CLASS.set(context, change.rateClass);
        return RPCResult.of(advanceRevision(context, current));
    }

    @RPC
    public RPCResult<RoomState> describeRoom(final Context context) {
        return RPCResult.of(readRoomState(context));
    }

    private static long currentRevision(final Context context) {
        final Long value = REVISION.get(context);
        return value == null ? 0L : value;
    }

    private static RoomChangeOutcome advanceRevision(final Context context, final long current) {
        REVISION.set(context, current + 1);
        return RoomChangeOutcome.applied(readRoomState(context));
    }

    private static RoomState readRoomState(final Context context) {
        final RoomState room = new RoomState();
        room.registrationNumber = REGISTRATION_NUMBER.get(context);
        room.status = STATUS.get(context);
        room.rateClass = RATE_CLASS.get(context);
        room.housekeepingNotes = HOUSEKEEPING_NOTES.get(context);
        room.lastCleanedAt = LAST_CLEANED_AT.get(context);
        room.keyCardSetup = KEY_CARD_SETUP.get(context);
        room.keyCardError = KEY_CARD_ERROR.get(context);
        room.revision = currentRevision(context);
        return room;
    }

    private static boolean isRfc3339(final String value) {
        if (value == null) {
            return false;
        }
        try {
            OffsetDateTime.parse(value);
            return true;
        } catch (final DateTimeParseException invalid) {
            return false;
        }
    }

    private static StepOptions revisionLockedOptions() {
        return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(REVISION)).build();
    }

    /** The registration plus the number the property system issued for it. */
    public static class NumberedRoomRegistration {
        public RoomRegistration registration;
        public String registrationNumber;

        public NumberedRoomRegistration() {
        }

        public NumberedRoomRegistration(final RoomRegistration registration, final String registrationNumber) {
            this.registration = registration;
            this.registrationNumber = registrationNumber;
        }
    }

    // dex:group group-id:register group-label:"Register"
    // dex:explanation text:"Get the room's registration number from the property system without holding the revision lock."
    final class IssueRegistrationNumber implements Step<RoomRegistration> {
        @Override
        public Class<RoomRegistration> getInputType() {
            return RoomRegistration.class;
        }

        // Unlocked: the update RPCs take the revision lock, so no external call runs under it.
        @Override
        public StepDecision execute(final Context context, final RoomRegistration registration) {
            final String registrationNumber = propertySystem.issueRoomRegistrationNumber(
                    context.getFlowId() + "-registration", registration.hotelCode, registration.roomNumber,
                    PROPERTY_SYSTEM_CALL_TIMEOUT);
            return StepDecision.goTo(
                    SaveRoomRecord.class, new NumberedRoomRegistration(registration, registrationNumber));
        }
    }

    // dex:group group-id:register group-label:"Register"
    // dex:explanation text:"Save the room record with its registration number and set revision 1."
    static final class SaveRoomRecord implements Step<NumberedRoomRegistration> {
        @Override
        public Class<NumberedRoomRegistration> getInputType() {
            return NumberedRoomRegistration.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return revisionLockedOptions();
        }

        @Override
        public StepDecision execute(final Context context, final NumberedRoomRegistration numbered) {
            final RoomRegistration registration = numbered.registration;
            // Re-check under the lock: a record already saved is never overwritten.
            final Long saved = REVISION.get(context);
            if (saved == null || saved == 0L) {
                REGISTRATION_NUMBER.set(context, numbered.registrationNumber);
                STATUS.set(context, registration.status);
                RATE_CLASS.set(context, registration.rateClass);
                HOUSEKEEPING_NOTES.set(context, registration.housekeepingNotes);
                LAST_CLEANED_AT.set(context, registration.lastCleanedAt);
                REVISION.set(context, 1L);
            }
            return StepDecision.goTo(SetUpKeyCards.class, registration);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Set up the room's key cards without holding the room's revision lock."
    final class SetUpKeyCards implements Step<RoomRegistration> {
        @Override
        public Class<RoomRegistration> getInputType() {
            return RoomRegistration.class;
        }

        @Override
        public StepOptions getStepOptions() {
            // The provider call is silent for minutes; the default heartbeat timeout would fail it.
            return StepOptions.newBuilder()
                    .executeMethodTimeout(KEY_CARD_ATTEMPT_LIMIT)
                    .heartbeatTimeout(KEY_CARD_ATTEMPT_LIMIT)
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(3)
                            .totalDuration(KEY_CARD_RETRY_BUDGET)
                            .build())
                    .onExecuteFailureProceedTo(RecordKeyCardFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(final Context context, final RoomRegistration registration) {
            final KeyCardSetup setup = keyCards.setUpRoomKeyCards(
                    context.getFlowId() + "-keycards", registration.hotelCode, registration.roomNumber,
                    KEY_CARD_CALL_TIMEOUT);
            return StepDecision.goTo(RecordKeyCardResult.class, setup);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Add the key-card result to the room record and advance its revision."
    static final class RecordKeyCardResult implements Step<KeyCardSetup> {
        @Override
        public Class<KeyCardSetup> getInputType() {
            return KeyCardSetup.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return revisionLockedOptions();
        }

        @Override
        public StepDecision execute(final Context context, final KeyCardSetup setup) {
            KEY_CARD_SETUP.set(context, setup);
            REVISION.set(context, currentRevision(context) + 1);
            // No Step stays active; the room Flow keeps running so its RPCs accept later changes.
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Record that key-card setup failed, keeping the room open for changes."
    static final class RecordKeyCardFailure implements Step<RoomRegistration> {
        @Override
        public Class<RoomRegistration> getInputType() {
            return RoomRegistration.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return revisionLockedOptions();
        }

        @Override
        public StepDecision execute(final Context context, final RoomRegistration registration) {
            final RecoveryErrorInfo failure = context.getRecoveryError();
            KEY_CARD_ERROR.set(context, failure == null ? "key-card setup failed" : failure.getDetail());
            REVISION.set(context, currentRevision(context) + 1);
            return StepDecision.deadEnd();
        }
    }
}
