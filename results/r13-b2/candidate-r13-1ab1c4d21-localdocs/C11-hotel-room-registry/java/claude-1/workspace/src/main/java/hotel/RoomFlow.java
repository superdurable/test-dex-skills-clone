package hotel;

import io.superdurable.dex.*;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Set;

/**
 * One long-lived Flow per room (Flow ID "room~{hotel}~{room}"), the room's own record.
 *
 * Model:
 *  RegisterWithPms  (execute: PMS call keyed by flow id, then saves the record, revision 1, starts key cards)
 *  SetupKeyCards    (execute: one long key-card call keyed by flow id; holds NO lock)
 *  RecordKeyCards / RecordKeyCardFailure (short, locked: add the key-card result to the record)
 * After that the Flow stays open with no active Step; all later changes are the locked RPC changeRoom.
 *
 * Every attribute except `revision` is synced to the PostgreSQL table room_states (see schema.sql).
 * `revision` is the single lock for the record and the change marker the front desk waits on.
 */
public class RoomFlow implements Flow<RoomFlow.Registration> {
    public static final Set<String> STATUSES = Set.of("CLEAN_VACANT", "OCCUPIED", "NEEDS_CLEANING", "OUT_OF_ORDER");

    // ---- DTOs ----
    public record Registration(String hotelCode, String roomNumber, String status, String rateClass,
                               String housekeepingNotes) {
        public Registration() { this(null, null, null, null, null); }
    }

    public record KeyCardResult(String setupId, String lockId, String encoderProfile) {
        public KeyCardResult() { this(null, null, null); }
    }

    /** All fields optional; null = leave unchanged. expectedRevision, if given, must equal the current revision. */
    public record RoomChange(String status, String rateClass, String housekeepingNotes, Long expectedRevision) {
        public RoomChange() { this(null, null, null, null); }
    }

    /** outcome: APPLIED | STALE | NOT_REGISTERED | INVALID */
    public record ChangeResult(String outcome, Long revision, String detail) {
        public ChangeResult() { this(null, null, null); }
    }

    // ---- state (single committed record, one Attribute per column) ----
    public final Attribute<Long> revision = Attribute.define("revision", Long.class);
    public final Attribute<String> registrationNumber = Attribute.define("registrationNumber", String.class).syncToAttributeStore();
    public final Attribute<String> status = Attribute.define("status", String.class).syncToAttributeStore();
    public final Attribute<String> rateClass = Attribute.define("rateClass", String.class).syncToAttributeStore();
    public final Attribute<String> housekeepingNotes = Attribute.define("housekeepingNotes", String.class).syncToAttributeStore();
    public final Attribute<String> lastCleanedAt = Attribute.define("lastCleanedAt", String.class).syncToAttributeStore();
    public final Attribute<String> keyCardStatus = Attribute.define("keyCardStatus", String.class).syncToAttributeStore();
    public final Attribute<String> keyCardSetupId = Attribute.define("keyCardSetupId", String.class).syncToAttributeStore();
    public final Attribute<String> lockId = Attribute.define("lockId", String.class).syncToAttributeStore();
    public final Attribute<String> encoderProfile = Attribute.define("encoderProfile", String.class).syncToAttributeStore();

    private final Services services;
    private final RegisterWithPms registerWithPms = new RegisterWithPms();
    private final SetupKeyCards setupKeyCards = new SetupKeyCards();
    private final RecordKeyCards recordKeyCards = new RecordKeyCards();
    private final RecordKeyCardFailure recordKeyCardFailure = new RecordKeyCardFailure();

    public RoomFlow(Services services) { this.services = services; }

    @Override
    public StepList<Registration> getSteps() {
        return StepList.startStep(registerWithPms).otherSteps(setupKeyCards, recordKeyCards, recordKeyCardFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(revision, registrationNumber, status, rateClass, housekeepingNotes,
                lastCleanedAt, keyCardStatus, keyCardSetupId, lockId, encoderProfile);
    }

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Get the registration number from the property management system and save the room record."
    final class RegisterWithPms implements Step<Registration> {
        public Class<Registration> getInputType() { return Registration.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(45))
                    .heartbeatTimeout(Duration.ofSeconds(60))
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Registration in) {
            String number;
            try {
                // reference = Flow ID: stable across retries, overlapping attempts and time travel.
                number = services.registrationNumber("pms-" + context.getFlowId(), in.hotelCode(), in.roomNumber());
            } catch (java.io.IOException e) {
                throw new RuntimeException(e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
            // No RPC can change the room before revision exists, so this write needs no lock.
            registrationNumber.set(context, number);
            status.set(context, in.status());
            rateClass.set(context, in.rateClass());
            housekeepingNotes.set(context, in.housekeepingNotes() == null ? "" : in.housekeepingNotes());
            if ("CLEAN_VACANT".equals(in.status())) {
                lastCleanedAt.set(context, Instant.now().toString());
            }
            keyCardStatus.set(context, "PENDING");
            revision.set(context, 1L);
            return StepDecision.goTo(SetupKeyCards.class, in);
        }
    }

    // dex:group group-id:keycards group-label:"Key cards"
    // dex:explanation text:"Run the slow key-card setup for the room without holding any lock."
    final class SetupKeyCards implements Step<Registration> {
        public Class<Registration> getInputType() { return Registration.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(10))
                    .heartbeatTimeout(Duration.ofMinutes(10)) // one silent call up to 8 minutes
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).totalDuration(Duration.ofHours(2)).build())
                    .onExecuteFailureProceedTo(RecordKeyCardFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Registration in) {
            try {
                KeyCardResult r = services.keyCardSetup("keys-" + context.getFlowId(), in.hotelCode(), in.roomNumber());
                return StepDecision.goTo(RecordKeyCards.class, r);
            } catch (java.io.IOException e) {
                throw new RuntimeException(e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
        }
    }

    // dex:group group-id:keycards group-label:"Key cards"
    // dex:explanation text:"Add the finished key-card result to the room record."
    final class RecordKeyCards implements Step<KeyCardResult> {
        public Class<KeyCardResult> getInputType() { return KeyCardResult.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision)).build();
        }

        @Override
        public StepDecision execute(Context context, KeyCardResult r) {
            keyCardSetupId.set(context, r.setupId());
            lockId.set(context, r.lockId());
            encoderProfile.set(context, r.encoderProfile());
            keyCardStatus.set(context, "READY");
            revision.set(context, revision.get(context) + 1);
            return StepDecision.deadEnd(); // the room Flow stays open for changes
        }
    }

    // dex:group group-id:keycards group-label:"Key cards"
    // dex:explanation text:"Record that key-card setup failed so staff can see it."
    final class RecordKeyCardFailure implements Step<Registration> {
        public Class<Registration> getInputType() { return Registration.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision)).build();
        }

        @Override
        public StepDecision execute(Context context, Registration in) {
            keyCardStatus.set(context, "FAILED");
            revision.set(context, revision.get(context) + 1);
            return StepDecision.deadEnd();
        }
    }

    /**
     * The only write path for staff changes. Holds the record lock; a concurrent change fails at once with a
     * lock conflict, which the caller reports as "try again". Nothing external is called here.
     */
    @RPC(lockAttributes = {"revision"})
    public RPCResult<ChangeResult> changeRoom(Context context, RoomChange c) {
        Long current = revision.get(context);
        if (current == null) {
            return RPCResult.of(new ChangeResult("NOT_REGISTERED", null, "room is still being registered"));
        }
        if (c.expectedRevision() != null && c.expectedRevision() != current) {
            return RPCResult.of(new ChangeResult("STALE", current, "room changed since revision " + c.expectedRevision()));
        }
        if (c.status() != null && !STATUSES.contains(c.status())) {
            return RPCResult.of(new ChangeResult("INVALID", current, "unknown status " + c.status()));
        }
        if (c.rateClass() != null && c.rateClass().isBlank()) {
            return RPCResult.of(new ChangeResult("INVALID", current, "rateClass must not be blank"));
        }
        boolean changed = false;
        if (c.status() != null && !c.status().equals(status.get(context))) {
            if ("CLEAN_VACANT".equals(c.status())) {
                lastCleanedAt.set(context, Instant.now().toString());
            }
            status.set(context, c.status());
            changed = true;
        }
        if (c.rateClass() != null && !c.rateClass().equals(rateClass.get(context))) {
            rateClass.set(context, c.rateClass());
            changed = true;
        }
        if (c.housekeepingNotes() != null && !c.housekeepingNotes().equals(housekeepingNotes.get(context))) {
            housekeepingNotes.set(context, c.housekeepingNotes());
            changed = true;
        }
        if (!changed) {
            return RPCResult.of(new ChangeResult("APPLIED", current, "no change"));
        }
        revision.set(context, current + 1);
        return RPCResult.of(new ChangeResult("APPLIED", current + 1, null));
    }

    public List<Attribute<String>> roomColumns() {
        return List.of(registrationNumber, status, rateClass, housekeepingNotes, lastCleanedAt,
                keyCardStatus, keyCardSetupId, lockId, encoderProfile);
    }
}
