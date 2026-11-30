package com.hotel.rooms;

import com.hotel.rooms.RoomModels.Change;
import com.hotel.rooms.RoomModels.Details;
import com.hotel.rooms.RoomModels.EditResult;
import com.hotel.rooms.RoomModels.EditStatus;
import com.hotel.rooms.RoomModels.KeyCardSetup;
import com.hotel.rooms.RoomModels.Registration;
import com.hotel.rooms.RoomModels.Status;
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
import io.superdurable.dex.StepDurability;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.time.Duration;

public class RoomFlow implements Flow<Void> {
    private static final System.Logger LOG = System.getLogger(RoomFlow.class.getName());

    public final Attribute<Registration> originalRegistration =
            Attribute.define("original_registration", Registration.class);
    public final Attribute<Long> revision = Attribute.define("revision", Long.class).syncToAttributeStore();
    public final Attribute<String> status = Attribute.define("status", String.class).syncToAttributeStore();
    public final Attribute<String> rateClass = Attribute.define("rate_class", String.class).syncToAttributeStore();
    public final Attribute<String> notes = Attribute.define("housekeeping_notes", String.class).syncToAttributeStore();
    public final Attribute<String> lastCleanedAt = Attribute.define("last_cleaned_at", String.class).syncToAttributeStore();
    public final Attribute<String> registrationNumber =
            Attribute.define("registration_number", String.class).syncToAttributeStore();
    public final Attribute<KeyCardSetup> keyCardSetup =
            Attribute.define("key_card_setup", KeyCardSetup.class).syncToAttributeStore();

    private final HotelServices services;
    private final RequestRegistrationNumber requestRegistrationNumber = new RequestRegistrationNumber();
    private final SaveRegistration saveRegistration = new SaveRegistration();
    private final SetUpKeyCards setUpKeyCards = new SetUpKeyCards();
    private final SaveKeyCardSetup saveKeyCardSetup = new SaveKeyCardSetup();
    private final RetryProvisioning retryProvisioning = new RetryProvisioning();

    RoomFlow(HotelServices services) {
        this.services = services;
    }

    @Override
    public StepList<Void> getSteps() {
        return StepList.startStep(requestRegistrationNumber)
                .otherSteps(saveRegistration, setUpKeyCards, saveKeyCardSetup, retryProvisioning);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(originalRegistration, revision, status, rateClass, notes, lastCleanedAt,
                registrationNumber, keyCardSetup);
    }

    @RPC(lockAttributes = {"revision"})
    public RPCResult<EditResult> changeRoom(Context context, Change change) {
        Long current = revision.get(context);
        if (current == null) return RPCResult.of(new EditResult(EditStatus.REGISTRATION_PENDING, 0));
        if (current != change.expectedRevision()) {
            return RPCResult.of(new EditResult(EditStatus.STALE_REVISION, current));
        }
        if (change.status() != null) status.set(context, change.status().name());
        if (change.rateClass() != null) rateClass.set(context, change.rateClass());
        if (change.housekeepingNotes() != null) notes.set(context, change.housekeepingNotes());
        if (change.setLastCleanedAt()) lastCleanedAt.set(context, change.lastCleanedAt());
        long next = current + 1;
        revision.set(context, next);
        return RPCResult.of(new EditResult(EditStatus.APPLIED, next));
    }

    // dex:group group-id:registration group-label:"Room registration"
    // dex:explanation text:"Request the room registration number using a stable PMS reference."
    class RequestRegistrationNumber implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(2).totalDuration(Duration.ofSeconds(40)).build())
                    .executeDurability(StepDurability.SYNC)
                    .onExecuteFailureProceedTo(RetryProvisioning.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            String number = services.registrationNumber(originalRegistration.get(context).room());
            return StepDecision.goTo(SaveRegistration.class, number);
        }
    }

    // dex:group group-id:registration group-label:"Room registration"
    // dex:explanation text:"Commit the room details and registration number together and schedule key-card setup."
    class SaveRegistration implements Step<String> {
        @Override public Class<String> getInputType() { return String.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision))
                    .executeDurability(StepDurability.SYNC).build();
        }

        @Override
        public StepDecision execute(Context context, String number) {
            Details initial = originalRegistration.get(context).details();
            Status initialStatus = initial.status();
            status.set(context, initialStatus.name());
            rateClass.set(context, initial.rateClass());
            notes.set(context, initial.housekeepingNotes());
            if (initial.lastCleanedAt() != null) lastCleanedAt.set(context, initial.lastCleanedAt());
            registrationNumber.set(context, number);
            revision.set(context, 1L);
            return StepDecision.goTo(SetUpKeyCards.class, null);
        }
    }

    // dex:group group-id:key-cards group-label:"Key-card setup"
    // dex:explanation text:"Set up the room's lock and card encoder while staff can continue editing the room."
    class SetUpKeyCards implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepOptions getStepOptions() {
            Duration attempt = Duration.ofMinutes(9);
            return StepOptions.newBuilder()
                    .executeMethodTimeout(attempt)
                    .heartbeatTimeout(attempt)
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(2).totalDuration(Duration.ofMinutes(19)).build())
                    .executeDurability(StepDurability.SYNC)
                    .onExecuteFailureProceedTo(RetryProvisioning.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            KeyCardSetup setup = services.setupKeyCards(originalRegistration.get(context).room());
            return StepDecision.goTo(SaveKeyCardSetup.class, setup);
        }
    }

    // dex:group group-id:key-cards group-label:"Key-card setup"
    // dex:explanation text:"Add the key-card result to the latest room state and advance its revision."
    class SaveKeyCardSetup implements Step<KeyCardSetup> {
        @Override public Class<KeyCardSetup> getInputType() { return KeyCardSetup.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision))
                    .executeDurability(StepDurability.SYNC).build();
        }

        @Override
        public StepDecision execute(Context context, KeyCardSetup setup) {
            keyCardSetup.set(context, setup);
            revision.set(context, revision.get(context) + 1);
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:recovery group-label:"Provider recovery"
    // dex:explanation text:"Wait before retrying the failed provider operation with the original reference."
    class RetryProvisioning implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public Wait waitFor(Context context, Void input) {
            LOG.log(System.Logger.Level.WARNING, "Provisioning retry scheduled for {0}", context.getFlowId());
            return Wait.until(Timer.byDuration(Duration.ofMinutes(1)));
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            if (revision.get(context) == null) return StepDecision.goTo(RequestRegistrationNumber.class, null);
            return StepDecision.goTo(SetUpKeyCards.class, null);
        }
    }
}
