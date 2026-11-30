package hotel;

import io.superdurable.dex.*;
import java.time.Duration;

/** One permanent Flow owns one room. */
public class RoomFlow implements Flow<RoomFlow.Registration> {
    public enum Status { CLEAN_VACANT, OCCUPIED, NEEDS_CLEANING, OUT_OF_ORDER }
    public record Registration(String hotelCode, String roomNumber, Status status, String rateClass,
                               String housekeepingNotes, String lastCleaned) {}
    public record Room(Status status, String rateClass, String housekeepingNotes, String lastCleaned,
                       String keyCardResult) {}
    public record Change(long expectedRevision, Status status, String rateClass,
                         String housekeepingNotes, String lastCleaned) {}
    public record ChangeResult(boolean applied, long revision, Room room) {}

    public final Attribute<String> hotelCode = Attribute.define("hotel_code", String.class).syncToAttributeStore();
    public final Attribute<String> roomNumber = Attribute.define("room_number", String.class).syncToAttributeStore();
    public final Attribute<String> registrationHash = Attribute.define("registration_hash", String.class);
    public final Attribute<Room> room = Attribute.define("room", Room.class).syncToAttributeStore();
    public final Attribute<Long> revision = Attribute.define("revision", Long.class).syncToAttributeStore();
    private final SetupKeyCards setup = new SetupKeyCards();
    private final SaveKeyCards save = new SaveKeyCards();
    @Override public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(hotelCode, roomNumber, registrationHash, room, revision); }
    @Override public StepList<Registration> getSteps() { return StepList.startStep(setup).otherSteps(save); }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Set up key cards with a stable idempotency key."
    public final class SetupKeyCards implements Step<Registration> {
        @Override public Class<Registration> getInputType() { return Registration.class; }
        @Override public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofMinutes(10)).build(); }
        @Override public StepDecision execute(Context context, Registration input) {
            String result = fixedKeyCardSetup(context.getFlowId());
            return StepDecision.goTo(SaveKeyCards.class, result);
        }
    }
    // This substitute is deterministic and idempotent for the given key.
    private String fixedKeyCardSetup(String idempotencyKey) { return "key cards ready"; }

    // dex:group group-id:key-cards group-label:"Key cards"
    // dex:explanation text:"Merge the key-card result into the latest room state."
    public final class SaveKeyCards implements Step<String> {
        @Override public Class<String> getInputType() { return String.class; }
        @Override public StepOptions getStepOptions() { return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision)).build(); }
        @Override public StepDecision execute(Context context, String result) {
            Room current = room.get(context);
            room.set(context, new Room(current.status(), current.rateClass(), current.housekeepingNotes(), current.lastCleaned(), result));
            revision.set(context, revision.get(context) + 1);
            return StepDecision.deadEnd();
        }
    }
    /** Re-emit authoritative values after an Attribute Store delivery was dropped. */
    @RPC(lockAttributes = {"revision"})
    public RPCResult<Long> repairRoomProjection(Context context) {
        room.set(context, room.get(context));
        long next = revision.get(context) + 1;
        revision.set(context, next);
        hotelCode.set(context, hotelCode.get(context));
        roomNumber.set(context, roomNumber.get(context));
        return RPCResult.of(next);
    }
    @RPC(lockAttributes = {"revision"})
    public RPCResult<ChangeResult> changeRoom(Context context, Change change) {
        Room current = room.get(context);
        long version = revision.get(context);
        if (change.expectedRevision() != version) return RPCResult.of(new ChangeResult(false, version, current));
        Room updated = new Room(change.status(), change.rateClass(), change.housekeepingNotes(), change.lastCleaned(), current.keyCardResult());
        room.set(context, updated);
        revision.set(context, version + 1);
        return RPCResult.of(new ChangeResult(true, version + 1, updated));
    }
}
