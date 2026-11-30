package hotel;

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
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;
import java.time.Duration;

public class RoomFlow implements Flow<Room.Register> {
    public final Attribute<Room.Register> registration = Attribute.define("registration_request", Room.Register.class);
    public final Attribute<Room> state = Attribute.define("room_state", Room.class).syncToAttributeStore();
    public final Attribute<Long> revision = Attribute.define("revision", Long.class);

    private final HotelServices services;
    private final AssignRegistrationNumber assignRegistrationNumber = new AssignRegistrationNumber();
    private final WaitToRetryRegistration waitToRetryRegistration = new WaitToRetryRegistration();
    private final SetUpKeyCards setUpKeyCards = new SetUpKeyCards();
    private final WaitToRetryKeyCards waitToRetryKeyCards = new WaitToRetryKeyCards();
    private final SaveKeyCardSetup saveKeyCardSetup = new SaveKeyCardSetup();

    RoomFlow(HotelServices services) {
        this.services = services;
    }

    @Override
    public StepList<Room.Register> getSteps() {
        return StepList.startStep(assignRegistrationNumber)
                .otherSteps(waitToRetryRegistration, setUpKeyCards, waitToRetryKeyCards, saveKeyCardSetup);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(registration, state, revision);
    }

    public enum EditOutcome { APPLIED, VERSION_CONFLICT, REGISTRATION_PENDING }
    public record EditResult(EditOutcome outcome, Room room) {}

    @RPC(lockAttributes = {"room_state"})
    public RPCResult<EditResult> editRoom(Context context, Room.Edit edit) {
        Room current = state.get(context);
        if (current == null) {
            return RPCResult.of(new EditResult(EditOutcome.REGISTRATION_PENDING, null));
        }
        if (current.revision() != edit.expectedRevision()) {
            return RPCResult.of(new EditResult(EditOutcome.VERSION_CONFLICT, current));
        }
        Room updated = current.apply(edit);
        save(context, updated);
        return RPCResult.of(new EditResult(EditOutcome.APPLIED, updated));
    }

    private void save(Context context, Room room) {
        state.set(context, room);
        revision.set(context, room.revision());
    }

    private void saveKeyCards(Context context, Room.KeyCardSetup setup) {
        Room current = state.get(context);
        save(context, current.withKeyCards(setup));
    }

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Get a PMS registration number and commit the first room record."
    final class AssignRegistrationNumber implements Step<Room.Register> {
        @Override
        public Class<Room.Register> getInputType() {
            return Room.Register.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(20))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).totalDuration(Duration.ofMinutes(2)).build())
                    .onExecuteFailureProceedTo(WaitToRetryRegistration.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Room.Register request) {
            String number = services.register(request.identity());
            // Edits can first write after this atomic commit has made the record visible.
            save(context, request.withRegistrationNumber(number));
            return StepDecision.goTo(SetUpKeyCards.class, request.identity());
        }
    }

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Wait before retrying the same PMS registration."
    final class WaitToRetryRegistration implements Step<Room.Register> {
        @Override
        public Class<Room.Register> getInputType() {
            return Room.Register.class;
        }

        @Override
        public Wait waitFor(Context context, Room.Register request) {
            return Wait.until(Timer.byDuration(Duration.ofMinutes(1)));
        }

        @Override
        public StepDecision execute(Context context, Room.Register request) {
            return StepDecision.goTo(AssignRegistrationNumber.class, request);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Set up the lock and encoder while the room stays available for edits."
    final class SetUpKeyCards implements Step<Room.Id> {
        @Override
        public Class<Room.Id> getInputType() {
            return Room.Id.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(9))
                    .heartbeatTimeout(Duration.ofMinutes(9))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).totalDuration(Duration.ofMinutes(30)).build())
                    .onExecuteFailureProceedTo(WaitToRetryKeyCards.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Room.Id room) {
            Room.KeyCardSetup setup = services.setUpKeyCards(room);
            return StepDecision.goTo(SaveKeyCardSetup.class, setup);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Wait before retrying key-card setup with the original reference."
    final class WaitToRetryKeyCards implements Step<Room.Id> {
        @Override
        public Class<Room.Id> getInputType() {
            return Room.Id.class;
        }

        @Override
        public Wait waitFor(Context context, Room.Id room) {
            return Wait.until(Timer.byDuration(Duration.ofMinutes(1)));
        }

        @Override
        public StepDecision execute(Context context, Room.Id room) {
            return StepDecision.goTo(SetUpKeyCards.class, room);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Merge the key-card result into the latest room record."
    final class SaveKeyCardSetup implements Step<Room.KeyCardSetup> {
        @Override
        public Class<Room.KeyCardSetup> getInputType() {
            return Room.KeyCardSetup.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state)).build();
        }

        @Override
        public StepDecision execute(Context context, Room.KeyCardSetup setup) {
            saveKeyCards(context, setup);
            return StepDecision.deadEnd();
        }
    }
}
