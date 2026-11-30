package com.hotel.rooms;

import com.hotel.rooms.Dtos.*;
import io.superdurable.dex.*;
import java.io.IOException;
import java.time.Duration;
import java.time.Instant;

/**
 * One long-lived Flow per room. The Flow ID is the room identity, so a room exists once.
 * The Flow owns the room's state; the table room_states is only a projection of these Attributes.
 *
 * Writers of room state (RPCs and the Steps that save a record) all hold the "revision" lock, so
 * two people changing one room never overwrite each other: one gets a lock conflict and retries.
 * No Step holds that lock during an external call.
 */
public class RoomFlow implements Flow<RoomRegistration> {
    /** Name of the Attribute Store (see attribute-store.yaml) that holds table room_states. */
    public static final String ATTRIBUTE_STORE = "room_states";

    /**
     * Flow ID = "room~" + hotel + "~" + room. ':' is reserved by Dex, so '~' separates the parts; codes
     * containing '~' are rejected at registration. Matches the store's rowKey.
     */
    public static String flowId(String hotelCode, String roomNumber) {
        return "room~" + hotelCode + "~" + roomNumber;
    }

    // Attribute names equal the column names of room_states (hotel_code and room_number come from the row key).
    public final Attribute<String> status = Attribute.define("status", String.class).syncToAttributeStore();
    public final Attribute<String> rateClass = Attribute.define("rate_class", String.class).syncToAttributeStore();
    public final Attribute<String> housekeepingNotes =
            Attribute.define("housekeeping_notes", String.class).syncToAttributeStore();
    /** ISO-8601 UTC text. */
    public final Attribute<String> lastCleanedAt =
            Attribute.define("last_cleaned_at", String.class).syncToAttributeStore();
    public final Attribute<String> registrationNumber =
            Attribute.define("registration_number", String.class).syncToAttributeStore();
    /** PENDING, READY or FAILED. */
    public final Attribute<String> keyCardState =
            Attribute.define("key_card_state", String.class).syncToAttributeStore();
    public final Attribute<String> keyCardSetupId =
            Attribute.define("key_card_setup_id", String.class).syncToAttributeStore();
    public final Attribute<String> keyCardLockId =
            Attribute.define("key_card_lock_id", String.class).syncToAttributeStore();
    public final Attribute<String> keyCardEncoderProfile =
            Attribute.define("key_card_encoder_profile", String.class).syncToAttributeStore();
    /** Bumped by every change; 0/absent until the record is saved. Also the lock for all writers. */
    public final Attribute<Long> revision = Attribute.define("revision", Long.class).syncToAttributeStore();

    private final ExternalServices services;
    private final RequestRegistrationNumber requestRegistrationNumber = new RequestRegistrationNumber();
    private final SaveRoomRecord saveRoomRecord = new SaveRoomRecord();
    private final SetUpKeyCards setUpKeyCards = new SetUpKeyCards();
    private final SaveKeyCardResult saveKeyCardResult = new SaveKeyCardResult();
    private final SaveKeyCardFailure saveKeyCardFailure = new SaveKeyCardFailure();

    /** Used by Client stubs, which never run Step code. */
    public RoomFlow() {
        this(null);
    }

    public RoomFlow(ExternalServices services) {
        this.services = services;
    }

    @Override
    public StepList<RoomRegistration> getSteps() {
        return StepList.startStep(requestRegistrationNumber)
                .otherSteps(saveRoomRecord, setUpKeyCards, saveKeyCardResult, saveKeyCardFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, rateClass, housekeepingNotes, lastCleanedAt, registrationNumber,
                keyCardState, keyCardSetupId, keyCardLockId, keyCardEncoderProfile, revision);
    }

    private long bump(Context context) {
        Long current = revision.get(context);
        long next = (current == null ? 0L : current) + 1L;
        revision.set(context, next);
        return next;
    }

    // ---------------------------------------------------------------- RPC

    /** The only write path for people. Locks the revision, so a concurrent change gets a lock conflict. */
    @RPC(lockAttributes = {"revision"})
    public RPCResult<RoomChangeResult> changeRoom(Context context, RoomChange change) {
        Long current = revision.get(context);
        if (current == null) {
            return RPCResult.of(new RoomChangeResult(false, "ROOM_NOT_READY", 0));
        }
        if (change.expectedRevision() != null && change.expectedRevision() != current) {
            return RPCResult.of(new RoomChangeResult(false, "STALE", current));
        }
        boolean clean = Boolean.TRUE.equals(change.markCleaned());
        boolean hasNote = change.appendNote() != null && !change.appendNote().isBlank();
        if (change.status() == null && change.rateClass() == null && !hasNote && !clean) {
            return RPCResult.of(new RoomChangeResult(false, "EMPTY_CHANGE", current));
        }
        if (change.status() != null && !RoomStatus.ALL.contains(change.status())) {
            return RPCResult.of(new RoomChangeResult(false, "INVALID_STATUS", current));
        }
        String newStatus = change.status() != null ? change.status() : status.get(context);
        if (clean) {
            if (RoomStatus.OCCUPIED.equals(newStatus)) {
                return RPCResult.of(new RoomChangeResult(false, "ROOM_OCCUPIED", current));
            }
            newStatus = RoomStatus.CLEAN_VACANT;
            lastCleanedAt.set(context, Instant.now().toString());
        }
        status.set(context, newStatus);
        if (change.rateClass() != null) {
            rateClass.set(context, change.rateClass());
        }
        if (hasNote) {
            String notes = housekeepingNotes.get(context);
            housekeepingNotes.set(context,
                    notes == null || notes.isEmpty() ? change.appendNote() : notes + "\n" + change.appendNote());
        }
        return RPCResult.of(new RoomChangeResult(true, null, bump(context)));
    }

    // ---------------------------------------------------------------- Steps

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Ask the property management system for the room's registration number."
    final class RequestRegistrationNumber implements Step<RoomRegistration> {
        @Override
        public Class<RoomRegistration> getInputType() {
            return RoomRegistration.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(45))
                    .executeRetry(RetryPolicy.newBuilder().maximumInterval(Duration.ofSeconds(20)).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, RoomRegistration room) {
            try {
                // The Flow ID is stable across retries and unique per room: a repeat returns the same number.
                String number = services.registrationNumber("pms:" + context.getFlowId(),
                        room.hotelCode(), room.roomNumber());
                return StepDecision.goTo(SaveRoomRecord.class, new RegisteredRoom(room, number));
            } catch (IOException e) {
                throw new IllegalStateException(e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
        }
    }

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Save the room record with its registration number."
    final class SaveRoomRecord implements Step<RegisteredRoom> {
        @Override
        public Class<RegisteredRoom> getInputType() {
            return RegisteredRoom.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision)).build();
        }

        @Override
        public StepDecision execute(Context context, RegisteredRoom registered) {
            RoomRegistration d = registered.details();
            registrationNumber.set(context, registered.registrationNumber());
            status.set(context, d.status());
            rateClass.set(context, d.rateClass());
            housekeepingNotes.set(context, d.housekeepingNotes());
            keyCardState.set(context, "PENDING");
            bump(context);
            return StepDecision.goTo(SetUpKeyCards.class, new KeyCardRequest(d.hotelCode(), d.roomNumber()));
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Set up the door lock and card encoder; takes minutes, holds no lock."
    final class SetUpKeyCards implements Step<KeyCardRequest> {
        @Override
        public Class<KeyCardRequest> getInputType() {
            return KeyCardRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            // One call answers within 8 minutes; the call is silent that long, so the heartbeat timeout
            // is above the method timeout.
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(9))
                    .heartbeatTimeout(Duration.ofMinutes(10))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(3)
                            .totalDuration(Duration.ofMinutes(40))
                            .maximumInterval(Duration.ofSeconds(30))
                            .build())
                    .onExecuteFailureProceedTo(SaveKeyCardFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, KeyCardRequest req) {
            try {
                // The same reference on every attempt is one setup at the key-card system.
                KeyCardResult result = services.keyCardSetup("keys:" + context.getFlowId(),
                        req.hotelCode(), req.roomNumber());
                return StepDecision.goTo(SaveKeyCardResult.class, result);
            } catch (IOException e) {
                throw new IllegalStateException(e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Add the key-card result to the room record."
    final class SaveKeyCardResult implements Step<KeyCardResult> {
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
            keyCardSetupId.set(context, result.setupId());
            keyCardLockId.set(context, result.lockId());
            keyCardEncoderProfile.set(context, result.encoderProfile());
            keyCardState.set(context, "READY");
            bump(context);
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Record that key-card setup failed after its retries."
    final class SaveKeyCardFailure implements Step<KeyCardRequest> {
        @Override
        public Class<KeyCardRequest> getInputType() {
            return KeyCardRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision)).build();
        }

        @Override
        public StepDecision execute(Context context, KeyCardRequest req) {
            keyCardState.set(context, "FAILED");
            bump(context);
            return StepDecision.deadEnd();
        }
    }
}
