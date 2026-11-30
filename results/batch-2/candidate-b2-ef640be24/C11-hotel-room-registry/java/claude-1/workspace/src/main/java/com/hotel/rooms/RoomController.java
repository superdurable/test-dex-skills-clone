package com.hotel.rooms;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.time.Duration;
import java.time.Instant;
import java.util.Optional;

/**
 * Service boundary: the only code that talks to the Dex Client. Every user action is one method.
 * Authorization of the caller (front desk, housekeeping, manager) belongs in front of this class.
 */
public class RoomController {
    public enum ChangeOutcome { APPLIED, TRY_AGAIN, INVALID, ROOM_NOT_FOUND }

    public record Registered(String flowId, String runId, RegisterRoomRequest room) {}

    public record ChangeResponse(ChangeOutcome outcome, Long revision, String message) {}

    /** A different room already exists under this hotel code and room number. */
    public static final class RoomConflictException extends RuntimeException {
        public RoomConflictException(String message) {
            super(message);
        }
    }

    private static final int LOCK_ATTEMPTS = 3;

    private final Client client;
    private final RoomFlow roomFlow;

    public RoomController(Client client, RoomFlow roomFlow) {
        this.client = client;
        this.roomFlow = roomFlow;
    }

    /**
     * Manager registers a room. Returns once the record is saved; key cards are set up afterwards.
     * The same details again return the same room; other details throw RoomConflictException.
     */
    public Registered registerRoom(RegisterRoomRequest request) {
        String flowId = RoomIds.flowId(request.hotelCode(), request.roomNumber());
        RoomStatus initialStatus = RoomStatus.parse(request.status());
        if (request.rateClass() == null || request.rateClass().isBlank()) {
            throw new IllegalArgumentException("rateClass is required");
        }
        if (request.lastCleanedAt() != null) {
            Instant.parse(request.lastCleanedAt());
        }
        StartFlowOptions.Builder options = StartFlowOptions.newBuilder()
                .requestId(RoomIds.registrationRequestId(request)) // same details => same request
                .ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .configOverride(FlowConfig.newBuilder().attributeStoreNames(RoomFlow.ATTRIBUTE_STORE).build())
                .addAttribute(roomFlow.status, initialStatus.name())
                .addAttribute(roomFlow.rateClass, request.rateClass().trim())
                .addAttribute(roomFlow.keyCardResult, "PENDING")
                .addAttribute(roomFlow.revision, 1L);
        if (request.housekeepingNotes() != null) {
            options.addAttribute(roomFlow.housekeepingNotes, request.housekeepingNotes());
        }
        if (request.lastCleanedAt() != null) {
            options.addAttribute(roomFlow.lastCleanedAt, request.lastCleanedAt());
        }
        try {
            String runId = client.startFlow(roomFlow, flowId, request, options.build());
            return new Registered(flowId, runId, request);
        } catch (FlowAlreadyStartedException exists) {
            throw new RoomConflictException(
                    "room " + flowId + " is already registered with different details");
        }
    }

    /** Front desk or housekeeping changes a room. TRY_AGAIN means nothing was applied. */
    public ChangeResponse changeRoom(String hotelCode, String roomNumber, RoomChange change) {
        String flowId = RoomIds.flowId(hotelCode, roomNumber);
        RoomFlow stub = client.newRpcStub(RoomFlow.class, flowId);
        for (int attempt = 1; ; attempt++) {
            try {
                RoomChangeResult result = client.invokeRPC(stub::applyRoomChange, change);
                return switch (result.outcome()) {
                    case RoomChangeResult.APPLIED ->
                            new ChangeResponse(ChangeOutcome.APPLIED, result.revision(), result.message());
                    case RoomChangeResult.STALE_REVISION ->
                            new ChangeResponse(ChangeOutcome.TRY_AGAIN, result.revision(), result.message());
                    default -> new ChangeResponse(ChangeOutcome.INVALID, result.revision(), result.message());
                };
            } catch (RpcLockConflictException busy) {
                // The handler did not run, so repeating is safe. Bounded, then ask the person to retry.
                if (attempt >= LOCK_ATTEMPTS) {
                    return new ChangeResponse(ChangeOutcome.TRY_AGAIN, null, "room is busy; try again");
                }
                pause(Duration.ofMillis(25L * attempt));
            } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException missing) {
                return new ChangeResponse(ChangeOutcome.ROOM_NOT_FOUND, null, "no such room");
            }
        }
    }

    /** Current committed state of a room, read in one request. */
    public Optional<RoomSnapshot> getRoom(String hotelCode, String roomNumber) {
        String flowId = RoomIds.flowId(hotelCode, roomNumber);
        try {
            AttributeValues v = client.getAttributes(flowId, roomFlow.status, roomFlow.rateClass,
                    roomFlow.housekeepingNotes, roomFlow.lastCleanedAt, roomFlow.keyCardResult, roomFlow.revision);
            return Optional.of(new RoomSnapshot(hotelCode, roomNumber,
                    v.get(roomFlow.status).orElse(null),
                    v.get(roomFlow.rateClass).orElse(null),
                    v.get(roomFlow.housekeepingNotes).orElse(null),
                    v.get(roomFlow.lastCleanedAt).orElse(null),
                    v.get(roomFlow.keyCardResult).orElse(null),
                    v.get(roomFlow.revision).orElse(0L)));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    /**
     * Front-desk screen: blocks until the room's revision is above lastSeenRevision (start with 0)
     * and returns the latest state, or empty when the timeout passes with no change. Intermediate
     * states may be skipped; the returned state is never older than the change that woke the wait.
     * The screen calls it again with the returned revision.
     */
    public Optional<RoomSnapshot> awaitRoomChange(
            String hotelCode, String roomNumber, long lastSeenRevision, Duration timeout) {
        String flowId = RoomIds.flowId(hotelCode, roomNumber);
        try {
            client.waitForAttributeMatch(flowId, roomFlow.revision,
                    AttributeMatch.greaterThan(lastSeenRevision),
                    WaitForAttributeOptions.newBuilder().requestTimeout(timeout).build());
        } catch (RequestTimeoutException unchanged) {
            return Optional.empty();
        } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException missing) {
            return Optional.empty();
        }
        return getRoom(hotelCode, roomNumber);
    }

    private static void pause(Duration d) {
        try {
            Thread.sleep(d.toMillis());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted", e);
        }
    }
}
