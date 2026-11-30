package com.hotel.rooms;

import com.hotel.rooms.Dtos.*;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.Optional;

/**
 * The application boundary: starts the room process, triggers every user action, reads state.
 * Every method blocks. The HTTP layer in {@link Main} only maps these to requests.
 */
public class RoomController {
    public static class RoomExistsWithDifferentDetails extends RuntimeException {
        public RoomExistsWithDifferentDetails(String m) { super(m); }
    }
    public static class RoomNotFound extends RuntimeException {
        public RoomNotFound(String m) { super(m); }
    }
    /** The change was not applied; the person should try again. */
    public static class TryAgain extends RuntimeException {
        public TryAgain(String m) { super(m); }
    }
    public static class InvalidRequest extends RuntimeException {
        public InvalidRequest(String m) { super(m); }
    }

    private final Client client;
    private final RoomFlow flow;

    public RoomController(Client client, RoomFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    /**
     * Register a room. Returns once the record with its registration number is saved; key-card setup
     * continues in the background and appears in the room later. Repeating the same details returns the
     * existing room (the request ID derives from the details, so the Server treats it as one start).
     */
    public RoomView register(RoomRegistration in) {
        if (blank(in.hotelCode()) || blank(in.roomNumber()) || blank(in.rateClass())) {
            throw new InvalidRequest("hotelCode, roomNumber and rateClass are required");
        }
        if (in.hotelCode().contains("~") || in.roomNumber().contains("~")) {
            throw new InvalidRequest("hotelCode and roomNumber must not contain '~'");
        }
        if (!RoomStatus.ALL.contains(in.status())) {
            throw new InvalidRequest("status must be one of " + RoomStatus.ALL);
        }
        String flowId = RoomFlow.flowId(in.hotelCode(), in.roomNumber());
        try {
            client.startFlow(flow, flowId, in, StartFlowOptions.newBuilder()
                    .requestId(fingerprint(in))
                    .ignoreAlreadyStarted(true)
                    .configOverride(flowConfig())
                    .build());
        } catch (FlowAlreadyStartedException e) {
            throw new RoomExistsWithDifferentDetails(
                    "room " + in.hotelCode() + "/" + in.roomNumber() + " is already registered with other details");
        }
        try {
            client.waitForAttributeMatch(flowId, flow.revision, AttributeMatch.greaterThanOrEqual(1L),
                    WaitForAttributeOptions.newBuilder().requestTimeout(Duration.ofSeconds(60)).build());
        } catch (RequestTimeoutException | LongPollTimeoutException e) {
            // The start is idempotent; the caller can register again with the same details.
            throw new TryAgain("registration number not saved yet");
        }
        return get(in.hotelCode(), in.roomNumber());
    }

    /** Apply one change. Throws TryAgain when it could not be applied (concurrent change or stale view). */
    public RoomChangeResult change(String hotelCode, String roomNumber, RoomChange change) {
        RoomFlow stub = client.newRpcStub(RoomFlow.class, RoomFlow.flowId(hotelCode, roomNumber));
        RoomChangeResult result;
        try {
            result = client.invokeRPC(stub::changeRoom, change);
        } catch (RpcLockConflictException e) {
            throw new TryAgain("someone else is changing this room right now");
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException e) {
            throw new RoomNotFound(hotelCode + "/" + roomNumber);
        } catch (RequestTimeoutException e) {
            throw new TryAgain("the change may not have been applied");
        } catch (DexServiceException e) {
            throw new TryAgain("the change could not be applied: " + e.getClass().getSimpleName());
        }
        if (!result.applied() && "STALE".equals(result.reason())) {
            throw new TryAgain("the room changed since you loaded it (revision " + result.revision() + ")");
        }
        if (!result.applied() && "ROOM_NOT_READY".equals(result.reason())) {
            throw new TryAgain("the room is still being registered");
        }
        return result;
    }

    /** Read all current room fields from one committed state. */
    public RoomView get(String hotelCode, String roomNumber) {
        String flowId = RoomFlow.flowId(hotelCode, roomNumber);
        AttributeValues v;
        try {
            v = client.getAttributes(flowId, List.of(flow.status, flow.rateClass, flow.housekeepingNotes,
                    flow.lastCleanedAt, flow.registrationNumber, flow.keyCardState, flow.keyCardSetupId,
                    flow.keyCardLockId, flow.keyCardEncoderProfile, flow.revision));
        } catch (FlowNotFoundException e) {
            throw new RoomNotFound(hotelCode + "/" + roomNumber);
        }
        long revision = v.get(flow.revision).orElse(0L);
        if (revision == 0L) {
            throw new RoomNotFound(hotelCode + "/" + roomNumber + " (registration not saved yet)");
        }
        return new RoomView(hotelCode, roomNumber, s(v.get(flow.status)), s(v.get(flow.rateClass)),
                s(v.get(flow.housekeepingNotes)), s(v.get(flow.lastCleanedAt)),
                s(v.get(flow.registrationNumber)), revision,
                new KeyCardView(s(v.get(flow.keyCardState)), s(v.get(flow.keyCardSetupId)),
                        s(v.get(flow.keyCardLockId)), s(v.get(flow.keyCardEncoderProfile))));
    }

    /**
     * Front-desk refresh: returns the room as soon as its revision is above {@code seenRevision}, or the
     * unchanged current room when {@code wait} passes. The screen calls it again with the revision it
     * got. Intermediate revisions may be skipped; the screen never stays on an old state, because the
     * wait compares with the current revision, not with events.
     */
    public RoomView watch(String hotelCode, String roomNumber, long seenRevision, Duration wait) {
        String flowId = RoomFlow.flowId(hotelCode, roomNumber);
        try {
            client.waitForAttributeMatch(flowId, flow.revision, AttributeMatch.greaterThan(seenRevision),
                    WaitForAttributeOptions.newBuilder().requestTimeout(wait).build());
        } catch (RequestTimeoutException | LongPollTimeoutException e) {
            // no change within the wait
        } catch (FlowNotFoundException e) {
            throw new RoomNotFound(hotelCode + "/" + roomNumber);
        }
        return get(hotelCode, roomNumber);
    }

    /**
     * Attribute Store sync into table room_states is on when ATTRIBUTE_STORE_NAME names a store configured
     * on the Server (normally "room_states", see attribute-store.yaml). A Server with no store configured
     * rejects any store name, so the name is opt-in per environment.
     */
    private static FlowConfig flowConfig() {
        String store = System.getenv("ATTRIBUTE_STORE_NAME");
        FlowConfig.Builder b = FlowConfig.newBuilder();
        if (store != null && !store.isBlank()) {
            b.attributeStoreNames(store);
        }
        return b.build();
    }

    private static String fingerprint(RoomRegistration in) {
        try {
            String canonical = String.join("\u0000", in.hotelCode(), in.roomNumber(), in.rateClass(),
                    in.status(), in.housekeepingNotes());
            byte[] d = MessageDigest.getInstance("SHA-256").digest(canonical.getBytes(StandardCharsets.UTF_8));
            return "register-" + HexFormat.of().formatHex(d);
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static boolean blank(String s) {
        return s == null || s.isBlank();
    }

    private static String s(Optional<String> o) {
        return o.orElse(null);
    }
}
