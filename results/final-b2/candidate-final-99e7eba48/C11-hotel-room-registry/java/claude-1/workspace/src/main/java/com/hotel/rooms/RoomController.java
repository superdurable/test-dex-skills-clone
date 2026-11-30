package com.hotel.rooms;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.Optional;

/** Minimal service boundary: every user action, plus reads and the front-desk watch. */
public class RoomController {
    private final Client client;
    private final RoomFlow flow;

    public RoomController(Client client, RoomFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    // ---- Manager: register ------------------------------------------------------------------

    /**
     * Returns once the room record is saved; key cards are set up afterwards by the Flow.
     * Same details again returns the existing room (no second key-card setup). Different details
     * for an existing room throw RoomConflictException.
     */
    public RoomView registerRoom(RoomRegistration reg) {
        String flowId = RoomFlow.flowId(reg.hotelCode(), reg.roomNumber());
        try {
            client.startFlow(flow, flowId, reg, flow.startOptions(reg, requestIdOf(reg)));
        } catch (FlowAlreadyStartedException differentDetails) {
            throw new RoomConflictException("room " + flowId + " already exists with different details");
        }
        // The business contract returns the room, which may already be an older registration.
        return getRoom(reg.hotelCode(), reg.roomNumber()).orElseThrow();
    }

    // ---- Front desk and housekeeping: changes ------------------------------------------------

    public ChangeResult checkIn(String hotel, String room, long seenRevision) {
        return change(hotel, room, new RoomChange(seenRevision, RoomStatus.OCCUPIED, null, null, null));
    }

    public ChangeResult checkOut(String hotel, String room, long seenRevision) {
        return change(hotel, room, new RoomChange(seenRevision, RoomStatus.NEEDS_CLEANING, null, null, null));
    }

    public ChangeResult markClean(String hotel, String room, long seenRevision) {
        return change(hotel, room,
                new RoomChange(seenRevision, RoomStatus.CLEAN_VACANT, null, null, Instant.now().toString()));
    }

    public ChangeResult markOutOfOrder(String hotel, String room, long seenRevision) {
        return change(hotel, room, new RoomChange(seenRevision, RoomStatus.OUT_OF_ORDER, null, null, null));
    }

    public ChangeResult returnToService(String hotel, String room, long seenRevision) {
        return change(hotel, room, new RoomChange(seenRevision, RoomStatus.NEEDS_CLEANING, null, null, null));
    }

    public ChangeResult changeRateClass(String hotel, String room, long seenRevision, String rateClass) {
        return change(hotel, room, new RoomChange(seenRevision, null, rateClass, null, null));
    }

    public ChangeResult updateHousekeepingNotes(String hotel, String room, long seenRevision, String notes) {
        return change(hotel, room, new RoomChange(seenRevision, null, null, notes, null));
    }

    /** STALE (also for a concurrent in-flight change) means: tell the person to try again. */
    public ChangeResult change(String hotel, String room, RoomChange change) {
        RoomFlow stub = client.newRpcStub(RoomFlow.class, RoomFlow.flowId(hotel, room));
        try {
            return client.invokeRPC(stub::changeRoom, change);
        } catch (RpcLockConflictException concurrent) {
            return new ChangeResult(ChangeResult.Outcome.STALE, change.expectedRevision(),
                    "room is being changed by someone else; try again");
        }
    }

    // ---- Reads -------------------------------------------------------------------------------

    public Optional<RoomView> getRoom(String hotel, String room) {
        try {
            AttributeValues v = client.getAttributes(RoomFlow.flowId(hotel, room),
                    flow.status, flow.rateClass, flow.housekeepingNotes,
                    flow.lastCleanedAt, flow.keycardResult, flow.revision);
            return Optional.of(new RoomView(hotel, room,
                    RoomStatus.valueOf(v.get(flow.status).orElseThrow()),
                    v.get(flow.rateClass).orElse(null),
                    v.get(flow.housekeepingNotes).orElse(""),
                    v.get(flow.lastCleanedAt).orElse(null),
                    v.get(flow.keycardResult).orElse(null),
                    v.get(flow.revision).orElseThrow()));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    /**
     * Front-desk watch. Blocks until the room's revision is above {@code seenRevision} and returns
     * the latest state; intermediate states may be skipped, but a change is never missed because
     * the wait compares with the current committed revision. Empty means no change within the
     * timeout; call again with the same revision.
     */
    public Optional<RoomView> watchRoom(String hotel, String room, long seenRevision, Duration timeout) {
        try {
            client.waitForAttributeMatch(RoomFlow.flowId(hotel, room), flow.revision,
                    AttributeMatch.greaterThan(seenRevision),
                    WaitForAttributeOptions.newBuilder().requestTimeout(timeout).build());
        } catch (RequestTimeoutException unchanged) {
            return Optional.empty();
        }
        return getRoom(hotel, room);
    }

    private static String requestIdOf(RoomRegistration r) {
        try {
            String canonical = String.join("\u0000", r.hotelCode(), r.roomNumber(), r.rateClass(), r.housekeepingNotes());
            byte[] d = MessageDigest.getInstance("SHA-256").digest(canonical.getBytes(StandardCharsets.UTF_8));
            return "register-" + HexFormat.of().formatHex(d);
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
