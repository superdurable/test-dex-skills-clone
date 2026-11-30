package hotel.rooms;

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

public class RoomFlow implements Flow<Room.Registration> {
    private static final System.Logger LOG = System.getLogger(RoomFlow.class.getName());

    public final Attribute<Room.Registration> originalRegistration =
            Attribute.define("original_registration", Room.Registration.class);
    public final Attribute<Room> roomState = Attribute.define("room_state", Room.class).syncToAttributeStore();
    public final Attribute<Long> revision = Attribute.define("revision", Long.class);

    private final RoomServices services;
    private final IssueRegistration issueRegistration = new IssueRegistration();
    private final SaveRegistration saveRegistration = new SaveRegistration();
    private final SetupKeyCards setupKeyCards = new SetupKeyCards();
    private final SaveKeyCards saveKeyCards = new SaveKeyCards();
    private final RetryRegistration retryRegistration = new RetryRegistration();
    private final RetryKeyCards retryKeyCards = new RetryKeyCards();

    RoomFlow(RoomServices services) {
        this.services = services;
    }

    @Override
    public StepList<Room.Registration> getSteps() {
        return StepList.startStep(issueRegistration)
                .otherSteps(saveRegistration, setupKeyCards, saveKeyCards, retryRegistration, retryKeyCards);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(originalRegistration, roomState, revision);
    }

    public enum UpdateStatus { APPLIED, REGISTERING, STALE }

    public record UpdateResult(UpdateStatus status, Room room) {}

    @RPC(lockAttributes = "room_state", timeoutSeconds = 10)
    public RPCResult<UpdateResult> updateRoom(Context context, Room.Change change) {
        Room current = roomState.get(context);
        if (current == null) {
            return RPCResult.of(new UpdateResult(UpdateStatus.REGISTERING, null));
        }
        if (change.expectedRevision() != current.revision()) {
            return RPCResult.of(new UpdateResult(UpdateStatus.STALE, current));
        }
        if (!current.details().equals(change.details())) {
            current = current.withDetails(change.details());
            save(context, current);
        }
        return RPCResult.of(new UpdateResult(UpdateStatus.APPLIED, current));
    }

    private void save(Context context, Room room) {
        roomState.set(context, room);
        revision.set(context, room.revision());
    }

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Obtain the room registration number from the property management system."
    final class IssueRegistration implements Step<Room.Registration> {
        @Override
        public Class<Room.Registration> getInputType() { return Room.Registration.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(20))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).build())
                    .onExecuteFailureProceedTo(RetryRegistration.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Room.Registration request) {
            String number = services.registrationNumber(request.identity());
            return StepDecision.goTo(SaveRegistration.class, number);
        }
    }

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Commit the room with its registration number and schedule key-card setup."
    final class SaveRegistration implements Step<String> {
        @Override
        public Class<String> getInputType() { return String.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(roomState)).build();
        }

        @Override
        public StepDecision execute(Context context, String number) {
            save(context, Room.registered(originalRegistration.get(context), number));
            return StepDecision.goTo(SetupKeyCards.class, null);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Set up the lock and encoder using a stable provider reference."
    final class SetupKeyCards implements Step<Void> {
        @Override
        public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(9))
                    .heartbeatTimeout(Duration.ofMinutes(9))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).totalDuration(Duration.ofMinutes(30))
                            .build())
                    .onExecuteFailureProceedTo(RetryKeyCards.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Void ignored) {
            Room.KeyCardSetup result = services.setUpKeyCards(originalRegistration.get(context).identity());
            return StepDecision.goTo(SaveKeyCards.class, result);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Merge the key-card result into the latest room state under the staff update lock."
    final class SaveKeyCards implements Step<Room.KeyCardSetup> {
        @Override
        public Class<Room.KeyCardSetup> getInputType() { return Room.KeyCardSetup.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(roomState)).build();
        }

        @Override
        public StepDecision execute(Context context, Room.KeyCardSetup result) {
            Room current = roomState.get(context);
            if (!result.equals(current.keyCardSetup())) {
                save(context, current.withKeyCardSetup(result));
            }
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Wait before trying the same registration reference again."
    final class RetryRegistration implements Step<Room.Registration> {
        @Override
        public Class<Room.Registration> getInputType() { return Room.Registration.class; }

        @Override
        public Wait waitFor(Context context, Room.Registration input) {
            LOG.log(System.Logger.Level.WARNING, "PMS registration will retry for {0}", context.getFlowId());
            return Wait.until(Timer.byDuration(Duration.ofSeconds(30)));
        }

        @Override
        public StepDecision execute(Context context, Room.Registration input) {
            return StepDecision.goTo(IssueRegistration.class, input);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Wait before trying the same key-card setup reference again."
    final class RetryKeyCards implements Step<Void> {
        @Override
        public Class<Void> getInputType() { return Void.class; }

        @Override
        public Wait waitFor(Context context, Void ignored) {
            LOG.log(System.Logger.Level.WARNING, "Key-card setup will retry for {0}", context.getFlowId());
            return Wait.until(Timer.byDuration(Duration.ofMinutes(1)));
        }

        @Override
        public StepDecision execute(Context context, Void ignored) {
            return StepDecision.goTo(SetupKeyCards.class, null);
        }
    }
}
