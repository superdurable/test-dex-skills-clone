package hotel;

import io.superdurable.dex.*;
import java.time.Duration;

/** One persistent Flow per room. */
public class RoomFlow implements Flow<RoomFlow.Registration> {
    public enum Status { CLEAN_VACANT, OCCUPIED, NEEDS_CLEANING, OUT_OF_ORDER }
    public record Registration(String hotelCode, String roomNumber, Status status, String rateClass,
                               String housekeepingNotes, String lastCleaned) { }
    public record State(String hotelCode, String roomNumber, Status status, String rateClass,
                        String housekeepingNotes, String lastCleaned, String keyCardResult, long revision) { }
    public record Change(long expectedRevision, Status status, String rateClass,
                         String housekeepingNotes, String lastCleaned) { }
    public record ChangeResult(boolean applied, State state) { }

    public final Attribute<Registration> registration = Attribute.define("registration", Registration.class);
    public final Attribute<State> state = Attribute.define("state", State.class);
    public final Attribute<Long> revision = Attribute.define("revision", Long.class).syncToAttributeStore();
    public final Attribute<String> hotelCode = Attribute.define("hotel_code", String.class).syncToAttributeStore();
    public final Attribute<String> roomNumber = Attribute.define("room_number", String.class).syncToAttributeStore();
    public final Attribute<String> status = Attribute.define("status", String.class).syncToAttributeStore();
    public final Attribute<String> rateClass = Attribute.define("rate_class", String.class).syncToAttributeStore();
    public final Attribute<String> notes = Attribute.define("housekeeping_notes", String.class).syncToAttributeStore();
    public final Attribute<String> lastCleaned = Attribute.define("last_cleaned", String.class).syncToAttributeStore();
    public final Attribute<String> keyCard = Attribute.define("key_card_result", String.class).syncToAttributeStore();
    private final SetUpKeyCards setUpKeyCards = new SetUpKeyCards();
    private final RecordKeyCards recordKeyCards = new RecordKeyCards();

    @Override public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(registration, state, revision, hotelCode, roomNumber, status,
                rateClass, notes, lastCleaned, keyCard);
    }
    @Override public StepList<Registration> getSteps() { return StepList.startStep(setUpKeyCards).otherSteps(recordKeyCards); }

    private void save(Context ctx, State s) {
        state.set(ctx, s); revision.set(ctx, s.revision());
        hotelCode.set(ctx, s.hotelCode()); roomNumber.set(ctx, s.roomNumber());
        status.set(ctx, s.status().name()); rateClass.set(ctx, s.rateClass());
        notes.set(ctx, s.housekeepingNotes()); lastCleaned.set(ctx, s.lastCleaned());
        keyCard.set(ctx, s.keyCardResult());
    }

    // dex:group group-id:room-setup group-label:"Room setup"
    // dex:explanation text:"Provision key cards after the room record is saved."
    final class SetUpKeyCards implements Step<Registration> {
        @Override public Class<Registration> getInputType() { return Registration.class; }
        @Override public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofMinutes(10))
                    .heartbeatTimeout(Duration.ofMinutes(10))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).totalDuration(Duration.ofMinutes(35)).build())
                    .build();
        }
        @Override public StepDecision execute(Context ctx, Registration input) {
            // Fixed result stands in for an idempotent provider keyed by ctx.getFlowId().
            String result = keyCardSetup(ctx.getFlowId());
            return StepDecision.goTo(RecordKeyCards.class, result);
        }
    }
    // dex:group group-id:room-setup group-label:"Room setup"
    // dex:explanation text:"Save key-card result alongside concurrent room changes."
    final class RecordKeyCards implements Step<String> {
        @Override public Class<String> getInputType() { return String.class; }
        @Override public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state)).build();
        }
        @Override public StepDecision execute(Context ctx, String result) {
            State s = state.get(ctx);
            save(ctx, new State(s.hotelCode(), s.roomNumber(), s.status(), s.rateClass(),
                    s.housekeepingNotes(), s.lastCleaned(), result, s.revision() + 1));
            return StepDecision.deadEnd();
        }
    }
    static String keyCardSetup(String idempotencyKey) { return "READY"; }

    @RPC(lockAttributes = {"state"})
    public RPCResult<ChangeResult> changeRoom(Context ctx, Change change) {
        State s = state.get(ctx);
        if (s.revision() != change.expectedRevision()) return RPCResult.of(new ChangeResult(false, s));
        State next = new State(s.hotelCode(), s.roomNumber(), change.status(), change.rateClass(),
                change.housekeepingNotes(), change.lastCleaned(), s.keyCardResult(), s.revision() + 1);
        save(ctx, next);
        return RPCResult.of(new ChangeResult(true, next));
    }
    @RPC public RPCResult<State> getRoom(Context ctx) { return RPCResult.of(state.get(ctx)); }
}
