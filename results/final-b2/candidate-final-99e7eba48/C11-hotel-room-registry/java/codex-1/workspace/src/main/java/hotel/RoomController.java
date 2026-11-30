package hotel;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.Objects;

/** A transport-neutral controller; callers can expose these methods at their trusted boundary. */
public final class RoomController {
    private final Client client;
    private final RoomFlow flow;
    private final boolean projectToPostgres;
    public RoomController(Client client, RoomFlow flow) { this(client, flow, true); }
    public RoomController(Client client, RoomFlow flow, boolean projectToPostgres) { this.client = client; this.flow = flow; this.projectToPostgres = projectToPostgres; }
    private static String hash(String s) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8))); }
        catch (NoSuchAlgorithmException e) { throw new AssertionError(e); }
    }
    private static String part(String s) { return s.length() + ":" + s; }
    public static String id(String hotel, String room) { return "room-" + hash(part(hotel) + part(room)); }
    private static void validate(RoomFlow.Registration r) {
        if (r == null || r.hotelCode() == null || r.hotelCode().isBlank() || r.roomNumber() == null || r.roomNumber().isBlank()
                || r.status() == null || r.rateClass() == null || r.rateClass().isBlank() || r.housekeepingNotes() == null)
            throw new IllegalArgumentException("hotel, room, status, rate class and notes are required");
        if (r.lastCleaned() != null) Instant.parse(r.lastCleaned());
    }
    public RoomFlow.State register(RoomFlow.Registration r) {
        validate(r);
        String id = id(r.hotelCode(), r.roomNumber());
        // Encode null separately from every possible string, and include every registration field.
        String request = hash(part(r.hotelCode()) + part(r.roomNumber()) + part(r.status().name())
                + part(r.rateClass()) + part(r.housekeepingNotes()) + (r.lastCleaned() == null ? "N" : "S" + part(r.lastCleaned())));
        RoomFlow.State initial = new RoomFlow.State(r.hotelCode(), r.roomNumber(), r.status(), r.rateClass(),
                r.housekeepingNotes(), r.lastCleaned(), null, 0);
        StartFlowOptions.Builder options = StartFlowOptions.newBuilder().requestId(request).ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .addAttribute(flow.registration, r).addAttribute(flow.state, initial).addAttribute(flow.revision, 0L)
                .addAttribute(flow.hotelCode, r.hotelCode()).addAttribute(flow.roomNumber, r.roomNumber())
                .addAttribute(flow.status, r.status().name()).addAttribute(flow.rateClass, r.rateClass())
                .addAttribute(flow.notes, r.housekeepingNotes());
        if (projectToPostgres) options.configOverride(FlowConfig.newBuilder().attributeStoreNames("rooms").build());
        if (r.lastCleaned() != null) options.addAttribute(flow.lastCleaned, r.lastCleaned());
        try { client.startFlow(flow, id, r, options.build()); }
        catch (FlowAlreadyStartedException conflict) {
            RoomFlow.Registration existing = client.getAttributes(id, flow.registration).get(flow.registration).orElseThrow();
            if (!Objects.equals(existing, r)) throw new IllegalArgumentException("room already registered with different details", conflict);
        }
        return getRoom(r.hotelCode(), r.roomNumber());
    }
    public RoomFlow.State getRoom(String hotel, String room) {
        RoomFlow stub = client.newRpcStub(RoomFlow.class, id(hotel, room));
        return client.invokeRPC(stub::getRoom);
    }
    public RoomFlow.ChangeResult changeRoom(String hotel, String room, RoomFlow.Change c) {
        if (c == null || c.status() == null || c.rateClass() == null || c.rateClass().isBlank() || c.housekeepingNotes() == null)
            throw new IllegalArgumentException("status, rate class and notes are required");
        if (c.lastCleaned() != null) Instant.parse(c.lastCleaned());
        RoomFlow stub = client.newRpcStub(RoomFlow.class, id(hotel, room));
        try { return client.invokeRPC(stub::changeRoom, c); }
        catch (RpcLockConflictException busy) { return new RoomFlow.ChangeResult(false, null); }
    }
    /** Long-poll the durable revision, then read the current state. Reissue with the returned revision. */
    public RoomFlow.State waitForChange(String hotel, String room, long afterRevision, Duration timeout) {
        String id = id(hotel, room);
        client.waitForAttributeMatch(id, flow.revision, AttributeMatch.greaterThan(afterRevision),
                WaitForAttributeOptions.newBuilder().requestTimeout(timeout).build());
        return getRoom(hotel, room);
    }
}
