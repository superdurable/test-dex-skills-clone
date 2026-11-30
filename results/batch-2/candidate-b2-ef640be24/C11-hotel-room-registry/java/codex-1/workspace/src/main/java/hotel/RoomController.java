package hotel;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Objects;

/** Trusted application boundary; callers authenticate and authorize managers and staff. */
public final class RoomController {
    public record Snapshot(String hotelCode, String roomNumber, long revision, RoomFlow.Room room) {}
    private final Client client;
    private final RoomFlow flow;
    public RoomController(Client client, RoomFlow flow) { this.client = client; this.flow = flow; }
    private static String encode(String value) { return Base64.getUrlEncoder().withoutPadding().encodeToString(value.getBytes(StandardCharsets.UTF_8)); }
    public static String flowId(String hotel, String number) { return "room-" + encode(hotel) + "." + encode(number); }
    private static String digest(RoomFlow.Registration r) {
        try {
            MessageDigest d = MessageDigest.getInstance("SHA-256");
            for (String s : new String[]{r.hotelCode(), r.roomNumber(), r.status().name(), r.rateClass(), r.housekeepingNotes(), r.lastCleaned()}) {
                byte[] b = s.getBytes(StandardCharsets.UTF_8);
                d.update(java.nio.ByteBuffer.allocate(4).putInt(b.length).array()); d.update(b);
            }
            return HexFormat.of().formatHex(d.digest());
        } catch (NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
    }
    private static void validate(String hotel, String number, RoomFlow.Status status, String rate, String notes, String cleaned) {
        if (hotel == null || hotel.isBlank() || number == null || number.isBlank() || status == null || rate == null || rate.isBlank() || notes == null || cleaned == null) throw new IllegalArgumentException("Required room details missing");
        if (!cleaned.isEmpty()) Instant.parse(cleaned);
    }
    public Snapshot registerRoom(RoomFlow.Registration r) {
        Objects.requireNonNull(r); validate(r.hotelCode(), r.roomNumber(), r.status(), r.rateClass(), r.housekeepingNotes(), r.lastCleaned());
        String id = flowId(r.hotelCode(), r.roomNumber()), hash = digest(r);
        RoomFlow.Room initial = new RoomFlow.Room(r.status(), r.rateClass(), r.housekeepingNotes(), r.lastCleaned(), null);
        try {
            client.startFlow(flow, id, r, StartFlowOptions.newBuilder().requestId(hash).ignoreAlreadyStarted(true)
                    .idReusePolicy(IdReusePolicy.DISALLOW).addAttribute(flow.hotelCode, r.hotelCode()).addAttribute(flow.roomNumber, r.roomNumber()).addAttribute(flow.registrationHash, hash)
                    .addAttribute(flow.room, initial).addAttribute(flow.revision, 1L)
                    .configOverride(FlowConfig.newBuilder().attributeStoreNames("rooms").build()).build());
            return getRoom(r.hotelCode(), r.roomNumber());
        } catch (FlowAlreadyStartedException conflict) {
            AttributeValues values = client.getAttributes(id, flow.registrationHash, flow.room, flow.revision);
            if (!values.get(flow.registrationHash).orElseThrow().equals(hash)) throw new IllegalStateException("Room already exists with different registration details", conflict);
            return new Snapshot(r.hotelCode(), r.roomNumber(), values.get(flow.revision).orElseThrow(), values.get(flow.room).orElseThrow());
        }
    }
    public Snapshot getRoom(String hotel, String number) {
        AttributeValues values = client.getAttributes(flowId(hotel, number), flow.room, flow.revision);
        return new Snapshot(hotel, number, values.get(flow.revision).orElseThrow(), values.get(flow.room).orElseThrow());
    }
    public RoomFlow.ChangeResult changeRoom(String hotel, String number, RoomFlow.Change change) {
        validate(hotel, number, change.status(), change.rateClass(), change.housekeepingNotes(), change.lastCleaned());
        try { return client.invokeRPC(client.newRpcStub(RoomFlow.class, flowId(hotel, number))::changeRoom, change); }
        catch (RpcLockConflictException contention) { throw new RetryChangeException("Room is being changed; try again", contention); }
    }
    public long repairRoomProjection(String hotel, String number) {
        try { return client.invokeRPC(client.newRpcStub(RoomFlow.class, flowId(hotel, number))::repairRoomProjection); }
        catch (RpcLockConflictException contention) { throw new RetryChangeException("Room is being changed; try again", contention); }
    }
    public Snapshot waitForChange(String hotel, String number, long afterRevision, Duration timeout) {
        client.waitForAttributeMatch(flowId(hotel, number), flow.revision, AttributeMatch.greaterThan(afterRevision),
                WaitForAttributeOptions.newBuilder().requestTimeout(timeout).build());
        return getRoom(hotel, number);
    }
    public static final class RetryChangeException extends RuntimeException { public RetryChangeException(String message, Throwable cause) { super(message, cause); } }
}
