package example.hotelrooms;

import example.hotelrooms.HotelRoomFlow.HousekeepingNotesChange;
import example.hotelrooms.HotelRoomFlow.RateClassChange;
import example.hotelrooms.HotelRoomFlow.RoomChangeOutcome;
import example.hotelrooms.HotelRoomFlow.RoomRegistration;
import example.hotelrooms.HotelRoomFlow.RoomState;
import example.hotelrooms.HotelRoomFlow.RoomStatusChange;
import io.superdurable.dex.AttributeMatch;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.FlowConfig;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.Registry;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.StepExecutionId;
import io.superdurable.dex.WaitForAttributeOptions;
import io.superdurable.dex.WaitForStepCompletionOptions;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.RequestTimeoutException;
import io.superdurable.dex.exceptions.RpcLockConflictException;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.Optional;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/** A minimal controller: register a room, change it from devices, and refresh a front-desk screen. */
public class HotelRoomController {
    private static final Duration REGISTER_TIMEOUT = Duration.ofSeconds(30);
    private static final Duration SCREEN_WAIT_TIMEOUT = Duration.ofSeconds(60);

    private final Client client;
    private final HotelRoomFlow flow;

    public HotelRoomController(final Client client, final HotelRoomFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    /** Registered with the saved record, or refused with a reason. */
    public static final class RegisterRoomResult {
        public final boolean registered;
        public final String flowId;
        public final RoomState room;
        public final String refusal;

        private RegisterRoomResult(
                final boolean registered, final String flowId, final RoomState room, final String refusal) {
            this.registered = registered;
            this.flowId = flowId;
            this.room = room;
            this.refusal = refusal;
        }
    }

    private static final Pattern ROOM_IDENTIFIER = Pattern.compile("[A-Za-z0-9]+");

    /** Letters and digits only, so "-" in the Flow ID and the rowKey separates exactly two parts. */
    public static boolean isRoomIdentifier(final String value) {
        return value != null && ROOM_IDENTIFIER.matcher(value).matches();
    }

    /** One Flow per room; the identifiers cannot contain "-", so two rooms never share a Flow ID. */
    public static String roomFlowId(final String hotelCode, final String roomNumber) {
        if (!isRoomIdentifier(hotelCode) || !isRoomIdentifier(roomNumber)) {
            throw new IllegalArgumentException("hotel code and room number may contain only letters and digits");
        }
        return "room-" + hotelCode + "-" + roomNumber;
    }

    /** Hashes every registration field in a fixed order, so only identical details share a Request ID. */
    public static String registrationRequestId(final RoomRegistration registration) {
        final StringBuilder canonical = new StringBuilder();
        for (final String field : new String[] {
                registration.hotelCode,
                registration.roomNumber,
                registration.status,
                registration.rateClass,
                registration.housekeepingNotes,
                registration.lastCleanedAt}) {
            final String value = field == null ? "" : field;
            canonical.append(value.length()).append(':').append(value).append(';');
        }
        try {
            final byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(canonical.toString().getBytes(StandardCharsets.UTF_8));
            return "register-room-" + HexFormat.of().formatHex(digest);
        } catch (final NoSuchAlgorithmException missing) {
            throw new IllegalStateException("SHA-256 is unavailable", missing);
        }
    }

    /** Registers a room and returns once its record and registration number are saved; key cards follow later. */
    public RegisterRoomResult registerRoom(final RoomRegistration registration) {
        if (!isRoomIdentifier(registration.hotelCode) || !isRoomIdentifier(registration.roomNumber)) {
            return new RegisterRoomResult(
                    false, "", null, "hotel code and room number may contain only letters and digits");
        }
        final String flowId = roomFlowId(registration.hotelCode, registration.roomNumber);
        final StartFlowOptions options = StartFlowOptions.newBuilder()
                .requestId(registrationRequestId(registration))
                .ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .configOverride(FlowConfig.newBuilder()
                        .attributeStoreNames(HotelRoomFlow.ROOM_STATE_STORE)
                        .build())
                .build();
        try {
            client.startFlow(flow, flowId, registration, options);
        } catch (final FlowAlreadyStartedException differentDetails) {
            return new RegisterRoomResult(
                    false, flowId, null, "this room is already registered with different details");
        }
        // A repeated identical registration attaches to the existing run and waits for the same Step.
        client.waitForStepCompletion(
                flowId,
                StepExecutionId.of("SaveRoomRecord"),
                WaitForStepCompletionOptions.newBuilder().requestTimeout(REGISTER_TIMEOUT).build());
        return new RegisterRoomResult(true, flowId, readRoom(registration.hotelCode, registration.roomNumber), "");
    }

    public RoomChangeOutcome changeRoomStatus(
            final String hotelCode, final String roomNumber, final RoomStatusChange change) {
        final HotelRoomFlow stub = roomStub(hotelCode, roomNumber);
        return applyRoomChange(() -> client.invokeRPC(stub::updateRoomStatus, change));
    }

    public RoomChangeOutcome changeHousekeepingNotes(
            final String hotelCode, final String roomNumber, final HousekeepingNotesChange change) {
        final HotelRoomFlow stub = roomStub(hotelCode, roomNumber);
        return applyRoomChange(() -> client.invokeRPC(stub::updateHousekeepingNotes, change));
    }

    public RoomChangeOutcome changeRateClass(
            final String hotelCode, final String roomNumber, final RateClassChange change) {
        final HotelRoomFlow stub = roomStub(hotelCode, roomNumber);
        return applyRoomChange(() -> client.invokeRPC(stub::updateRateClass, change));
    }

    /** Waits until the room changes after the revision the screen shows; empty when nothing changed in time. */
    public Optional<RoomState> watchRoom(final String hotelCode, final String roomNumber, final long lastSeenRevision) {
        try {
            client.waitForAttributeMatch(
                    roomFlowId(hotelCode, roomNumber),
                    HotelRoomFlow.REVISION,
                    AttributeMatch.greaterThan(lastSeenRevision),
                    WaitForAttributeOptions.newBuilder().requestTimeout(SCREEN_WAIT_TIMEOUT).build());
        } catch (final RequestTimeoutException nothingChanged) {
            return Optional.empty();
        }
        return Optional.of(readRoom(hotelCode, roomNumber));
    }

    public RoomState readRoom(final String hotelCode, final String roomNumber) {
        final HotelRoomFlow stub = roomStub(hotelCode, roomNumber);
        return client.invokeRPC(stub::describeRoom);
    }

    private HotelRoomFlow roomStub(final String hotelCode, final String roomNumber) {
        return client.newRpcStub(HotelRoomFlow.class, roomFlowId(hotelCode, roomNumber));
    }

    private static RoomChangeOutcome applyRoomChange(final Supplier<RoomChangeOutcome> invoke) {
        try {
            return invoke.get();
        } catch (final RpcLockConflictException concurrentChange) {
            return RoomChangeOutcome.refused("someone else is changing this room right now; try again");
        }
    }

    public static HotelRoomController create(final String serverAddress) {
        final HotelRoomFlow flow = new HotelRoomFlow(new FakePropertyManagementSystem(), new FakeKeyCardService());
        final BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-blob-cache/hotel-rooms", 1L << 28));
        final Client client = new Client(
                new Registry(List.of(flow)),
                cache,
                ClientOptions.newBuilder().serverAddress(serverAddress).build());
        return new HotelRoomController(client, flow);
    }

    /** Exercises every user action once against a running Dex Server and Worker. */
    public static void main(final String[] args) {
        final HotelRoomController controller = create(
                System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801"));
        final RoomRegistration registration = new RoomRegistration(
                "LIS01", "412", "cleanAndVacant", "deluxe-king", "extra pillows on request", "2026-11-24T09:30:00Z");
        final RegisterRoomResult registered = controller.registerRoom(registration);
        System.out.println("register: " + registered.registered
                + (registered.room == null ? "" : " " + registered.room.registrationNumber));
        System.out.println("register again, same details: " + controller.registerRoom(registration).registered);
        final RoomRegistration otherDetails = new RoomRegistration(
                "LIS01", "412", "cleanAndVacant", "standard", "extra pillows on request", "2026-11-24T09:30:00Z");
        System.out.println("register again, other details: " + controller.registerRoom(otherDetails).refusal);
        if (!registered.registered) {
            return;
        }

        final long seen = registered.room.revision;
        System.out.println("front desk: "
                + controller.changeRoomStatus("LIS01", "412", new RoomStatusChange("occupied", null)).applied);
        System.out.println("housekeeper: " + controller.changeHousekeepingNotes(
                "LIS01", "412", new HousekeepingNotesChange("guest asked for late check-out")).applied);
        System.out.println("revenue manager: " + controller.changeRateClass(
                "LIS01", "412", new RateClassChange("deluxe-king-flex")).applied);
        System.out.println("housekeeper: " + controller.changeRoomStatus(
                "LIS01", "412", new RoomStatusChange("cleanAndVacant", "2026-11-25T11:05:00Z")).applied);
        controller.watchRoom("LIS01", "412", seen)
                .ifPresent(room -> System.out.println("screen refresh: revision " + room.revision));
    }
}
