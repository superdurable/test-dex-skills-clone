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
import io.superdurable.dex.StepDurability;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.time.Duration;

public class RoomFlow implements Flow<RoomFlow.Registration> {
    public enum Status { CLEAN_AND_VACANT, OCCUPIED, NEEDS_CLEANING, OUT_OF_ORDER }

    public record Details(
            Status status, String rateClass, String housekeepingNotes, String lastCleanedAt) {}

    public record Registration(String hotelCode, String roomNumber, Details details) {}

    public record KeyCards(String setupId, String lockId, String encoderProfile) {}

    public record Room(
            String hotelCode, String roomNumber, Status status, String rateClass,
            String housekeepingNotes, String lastCleanedAt, String registrationNumber,
            KeyCards keyCards, long revision) {

        Details details() {
            return new Details(status, rateClass, housekeepingNotes, lastCleanedAt);
        }

        Room revise(Details details, KeyCards keys) {
            return new Room(hotelCode, roomNumber, details.status(), details.rateClass(),
                    details.housekeepingNotes(), details.lastCleanedAt(), registrationNumber,
                    keys, revision + 1);
        }
    }

    public record Edit(
            long expectedRevision, Status status, String rateClass, String housekeepingNotes,
            boolean changeLastCleanedAt, String lastCleanedAt) {}

    public enum EditOutcome { APPLIED, REVISION_CONFLICT, REGISTRATION_PENDING }

    public record EditReply(EditOutcome outcome, Room room) {}

    public final Attribute<Registration> originalRegistration =
            Attribute.define("original_registration", Registration.class);
    public final Attribute<Room> roomState =
            Attribute.define("room_state", Room.class).syncToAttributeStore();
    public final Attribute<Long> roomRevision = Attribute.define("room_revision", Long.class);

    private final HotelServices services;
    private final IssueRegistrationNumber issueRegistrationNumber = new IssueRegistrationNumber();
    private final SaveRegisteredRoom saveRegisteredRoom = new SaveRegisteredRoom();
    private final SetUpKeyCards setUpKeyCards = new SetUpKeyCards();
    private final SaveKeyCards saveKeyCards = new SaveKeyCards();
    private final RetryRegistration retryRegistration = new RetryRegistration();
    private final RetryKeyCards retryKeyCards = new RetryKeyCards();

    RoomFlow(HotelServices services) {
        this.services = services;
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(originalRegistration, roomState, roomRevision);
    }

    @Override
    public StepList<Registration> getSteps() {
        return StepList.startStep(issueRegistrationNumber)
                .otherSteps(saveRegisteredRoom, setUpKeyCards, saveKeyCards,
                        retryRegistration, retryKeyCards);
    }

    @RPC(lockAttributes = {"room_state"})
    public RPCResult<EditReply> editRoom(Context context, Edit edit) {
        Room current = roomState.get(context);
        if (current == null) {
            return RPCResult.of(new EditReply(EditOutcome.REGISTRATION_PENDING, null));
        }
        if (current.revision() != edit.expectedRevision()) {
            return RPCResult.of(new EditReply(EditOutcome.REVISION_CONFLICT, current));
        }
        Details changed = new Details(
                edit.status() != null ? edit.status() : current.status(),
                edit.rateClass() != null ? edit.rateClass() : current.rateClass(),
                edit.housekeepingNotes() != null ? edit.housekeepingNotes() : current.housekeepingNotes(),
                edit.changeLastCleanedAt() ? edit.lastCleanedAt() : current.lastCleanedAt());
        if (changed.equals(current.details())) {
            return RPCResult.of(new EditReply(EditOutcome.APPLIED, current));
        }
        Room updated = current.revise(changed, current.keyCards());
        saveRoom(context, updated);
        return RPCResult.of(new EditReply(EditOutcome.APPLIED, updated));
    }

    @RPC(lockAttributes = {"room_state"})
    public RPCResult<Boolean> republishRoom(Context context) {
        Room current = roomState.get(context);
        if (current != null) {
            roomState.set(context, current);
        }
        return RPCResult.of(current != null);
    }

    private void saveRoom(Context context, Room room) {
        roomState.set(context, room);
        roomRevision.set(context, room.revision());
    }

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Request a PMS registration number using the room's stable reference."
    public class IssueRegistrationNumber implements Step<Registration> {
        @Override
        public Class<Registration> getInputType() {
            return Registration.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeDurability(StepDurability.SYNC)
                    .executeMethodTimeout(Duration.ofSeconds(20))
                    .heartbeatTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3)
                            .totalDuration(Duration.ofMinutes(2)).build())
                    .onExecuteFailureProceedTo(RetryRegistration.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Registration registration) {
            String number = services.issueRegistrationNumber(context.getFlowId(), registration);
            return StepDecision.goTo(SaveRegisteredRoom.class, number);
        }
    }

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Commit the registered room and schedule key-card setup."
    public class SaveRegisteredRoom implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(roomState))
                    .executeDurability(StepDurability.SYNC).build();
        }

        @Override
        public StepDecision execute(Context context, String registrationNumber) {
            Registration registration = originalRegistration.get(context);
            Details details = registration.details();
            Room room = new Room(registration.hotelCode(), registration.roomNumber(),
                    details.status(), details.rateClass(), details.housekeepingNotes(),
                    details.lastCleanedAt(), registrationNumber, null, 1);
            saveRoom(context, room);
            return StepDecision.goTo(SetUpKeyCards.class, registration);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Request key-card setup without holding the room lock."
    public class SetUpKeyCards implements Step<Registration> {
        @Override
        public Class<Registration> getInputType() {
            return Registration.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeDurability(StepDurability.SYNC)
                    .executeMethodTimeout(Duration.ofMinutes(9))
                    .heartbeatTimeout(Duration.ofMinutes(9))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3)
                            .totalDuration(Duration.ofMinutes(30)).build())
                    .onExecuteFailureProceedTo(RetryKeyCards.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Registration registration) {
            KeyCards result = services.setUpKeyCards(context.getFlowId(), registration);
            return StepDecision.goTo(SaveKeyCards.class, result);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Merge key-card details into the latest room under the room lock."
    public class SaveKeyCards implements Step<KeyCards> {
        @Override
        public Class<KeyCards> getInputType() {
            return KeyCards.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(roomState))
                    .executeDurability(StepDurability.SYNC).build();
        }

        @Override
        public StepDecision execute(Context context, KeyCards keyCards) {
            Room current = roomState.get(context);
            if (!keyCards.equals(current.keyCards())) {
                saveRoom(context, current.revise(current.details(), keyCards));
            }
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Pause after exhausted PMS attempts before retrying with the same reference."
    public class RetryRegistration implements Step<Registration> {
        @Override
        public Class<Registration> getInputType() {
            return Registration.class;
        }

        @Override
        public Wait waitFor(Context context, Registration registration) {
            return Wait.until(Timer.byDuration(Duration.ofMinutes(1)));
        }

        @Override
        public StepDecision execute(Context context, Registration registration) {
            return StepDecision.goTo(IssueRegistrationNumber.class, registration);
        }
    }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Pause after exhausted key-card attempts before retrying with the same reference."
    public class RetryKeyCards implements Step<Registration> {
        @Override
        public Class<Registration> getInputType() {
            return Registration.class;
        }

        @Override
        public Wait waitFor(Context context, Registration registration) {
            return Wait.until(Timer.byDuration(Duration.ofMinutes(1)));
        }

        @Override
        public StepDecision execute(Context context, Registration registration) {
            return StepDecision.goTo(SetUpKeyCards.class, registration);
        }
    }
}
