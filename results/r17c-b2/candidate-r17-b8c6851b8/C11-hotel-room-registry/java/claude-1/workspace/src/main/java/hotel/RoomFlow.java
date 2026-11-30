package hotel;

import hotel.RoomDtos.*;
import io.superdurable.dex.*;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * One long-lived Flow per room (Flow ID = "room_{hotel}_{room}"). The Flow is the only writer of the
 * room's state. Every scalar Attribute is projected into table room_states (Attribute Store sync).
 * All writers (change RPCs and the Steps that record results) take the lock on "revision", so
 * concurrent changes are serialized and none is lost; revision grows on every change and is what
 * watchers wait on.
 */
public class RoomFlow implements Flow<RegisterRoom> {
    public static final String STORE = "room_states";

    // Attribute names equal the room_states column names.
    public final Attribute<String> status = Attribute.define("status", String.class).syncToAttributeStore();
    public final Attribute<String> rateClass = Attribute.define("rate_class", String.class).syncToAttributeStore();
    public final Attribute<String> housekeepingNotes = Attribute.define("housekeeping_notes", String.class).syncToAttributeStore();
    public final Attribute<String> lastCleanedAt = Attribute.define("last_cleaned_at", String.class).syncToAttributeStore();
    public final Attribute<String> registrationNumber = Attribute.define("registration_number", String.class).syncToAttributeStore();
    public final Attribute<String> keyCardStatus = Attribute.define("key_card_status", String.class).syncToAttributeStore();
    public final Attribute<String> keyCardSetupId = Attribute.define("key_card_setup_id", String.class).syncToAttributeStore();
    public final Attribute<String> keyCardLockId = Attribute.define("key_card_lock_id", String.class).syncToAttributeStore();
    public final Attribute<String> keyCardEncoderProfile = Attribute.define("key_card_encoder_profile", String.class).syncToAttributeStore();
    public final Attribute<Long> revision = Attribute.define("revision", Long.class).syncToAttributeStore();

    private final String servicesUrl;
    private final HttpClient http = HttpClient.newHttpClient();
    private final ObjectMapper json = new ObjectMapper();

    private final ObtainRegistrationNumber obtainRegistrationNumber = new ObtainRegistrationNumber();
    private final SaveRegistration saveRegistration = new SaveRegistration();
    private final SetUpKeyCards setUpKeyCards = new SetUpKeyCards();
    private final RecordKeyCards recordKeyCards = new RecordKeyCards();

    /** Used by the Client to build RPC stubs; no services needed. */
    public RoomFlow() { this(null); }

    public RoomFlow(String servicesUrl) { this.servicesUrl = servicesUrl; }

    public static String flowId(String hotelCode, String roomNumber) {
        return "room_" + hotelCode + "_" + roomNumber;
    }

    @Override
    public StepList<RegisterRoom> getSteps() {
        return StepList.startStep(obtainRegistrationNumber).otherSteps(saveRegistration, setUpKeyCards, recordKeyCards);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, rateClass, housekeepingNotes, lastCleanedAt, registrationNumber,
                keyCardStatus, keyCardSetupId, keyCardLockId, keyCardEncoderProfile, revision);
    }

    private JsonNodeLike post(String path, String body, Duration timeout) throws IOException, InterruptedException {
        HttpRequest req = HttpRequest.newBuilder(URI.create(servicesUrl + path))
                .timeout(timeout)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        return new JsonNodeLike(resp.statusCode(), json.readTree(resp.body()));
    }

    private record JsonNodeLike(int code, com.fasterxml.jackson.databind.JsonNode body) {}

    private String refBody(String reference, RegisterRoom d) throws IOException {
        return json.writeValueAsString(java.util.Map.of("reference", reference,
                "hotel_code", d.hotelCode(), "room_number", d.roomNumber()));
    }

    private long nextRevision(Context c) {
        Long r = revision.get(c);
        return (r == null ? 0L : r) + 1L;
    }

    // ---- Step 1: ask the property management system (external call, no lock held) ----
    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Ask the property management system for the room's registration number."
    final class ObtainRegistrationNumber implements Step<RegisterRoom> {
        public Class<RegisterRoom> getInputType() { return RegisterRoom.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(30)).build();
        }

        @Override
        public StepDecision execute(Context context, RegisterRoom d) {
            try {
                // Same reference on every attempt: the PMS returns the same number.
                var r = post("/pms/registration-numbers", refBody(context.getFlowId() + "|pms", d), Duration.ofSeconds(15));
                if (r.code() >= 400 && r.code() < 500) {
                    return StepDecision.forceFail("PMS refused registration: " + r.body());
                }
                if (r.code() != 200) throw new IllegalStateException("PMS answered " + r.code());
                return StepDecision.goTo(SaveRegistration.class,
                        new Registered(d, r.body().get("registration_number").asText()));
            } catch (IOException e) {
                throw new IllegalStateException("PMS call failed", e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
        }
    }

    // ---- Step 2: save the room record (short, locked, no external call) ----
    // dex:group group-id:registration group-label:"Registration"
    // dex:explanation text:"Save the room record with its registration number."
    final class SaveRegistration implements Step<Registered> {
        public Class<Registered> getInputType() { return Registered.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision)).build();
        }

        @Override
        public StepDecision execute(Context context, Registered in) {
            RegisterRoom d = in.details();
            status.set(context, d.status());
            rateClass.set(context, d.rateClass());
            housekeepingNotes.set(context, d.housekeepingNotes() == null ? "" : d.housekeepingNotes());
            if ("CLEAN_VACANT".equals(d.status())) lastCleanedAt.set(context, Instant.now().toString());
            registrationNumber.set(context, in.registrationNumber());
            keyCardStatus.set(context, "PENDING");
            revision.set(context, nextRevision(context));
            return StepDecision.goTo(SetUpKeyCards.class, in);
        }
    }

    // ---- Step 3: key-card setup, minutes long; unlocked, heartbeat sized to the call ----
    // dex:group group-id:keycards group-label:"Key cards"
    // dex:explanation text:"Set up the room's door lock and card encoder."
    final class SetUpKeyCards implements Step<Registered> {
        public Class<Registered> getInputType() { return Registered.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(10))
                    .heartbeatTimeout(Duration.ofMinutes(10))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5)
                            .initialInterval(Duration.ofSeconds(5)).totalDuration(Duration.ofHours(2)).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Registered in) {
            try {
                // Fixed reference per room: repeated setups are one setup at the key-card system.
                var r = post("/key-cards/room-setups", refBody(context.getFlowId() + "|keys", in.details()),
                        Duration.ofMinutes(9));
                if (r.code() != 200) throw new IllegalStateException("key-card system answered " + r.code());
                var b = r.body();
                return StepDecision.goTo(RecordKeyCards.class, new KeyCardResult(
                        b.get("setup_id").asText(), b.get("lock_id").asText(), b.get("encoder_profile").asText()));
            } catch (IOException e) {
                throw new IllegalStateException("key-card call failed", e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
        }
    }

    // ---- Step 4: add the key-card result to the room (short, locked) ----
    // dex:group group-id:keycards group-label:"Key cards"
    // dex:explanation text:"Add the key-card result to the room record."
    final class RecordKeyCards implements Step<KeyCardResult> {
        public Class<KeyCardResult> getInputType() { return KeyCardResult.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(revision)).build();
        }

        @Override
        public StepDecision execute(Context context, KeyCardResult k) {
            keyCardSetupId.set(context, k.setupId());
            keyCardLockId.set(context, k.lockId());
            keyCardEncoderProfile.set(context, k.encoderProfile());
            keyCardStatus.set(context, "READY");
            revision.set(context, nextRevision(context));
            return StepDecision.deadEnd(); // the room Flow stays open to take changes
        }
    }

    /** Apply a change. Locked on "revision": concurrent changes run one after another. */
    @RPC(lockAttributes = {"revision"})
    public RPCResult<Long> changeRoom(Context context, ChangeRoom c) {
        if (c.status() != null && !RoomDtos.STATUSES.contains(c.status())) {
            throw new IllegalArgumentException("unknown status " + c.status());
        }
        if (c.rateClass() != null && c.rateClass().isBlank()) {
            throw new IllegalArgumentException("rateClass must not be blank");
        }
        if (c.lastCleanedAt() != null) Instant.parse(c.lastCleanedAt());
        if (c.status() != null) status.set(context, c.status());
        if (c.rateClass() != null) rateClass.set(context, c.rateClass());
        if (c.housekeepingNotes() != null) housekeepingNotes.set(context, c.housekeepingNotes());
        if (c.lastCleanedAt() != null) {
            lastCleanedAt.set(context, c.lastCleanedAt());
        } else if ("CLEAN_VACANT".equals(c.status())) {
            lastCleanedAt.set(context, Instant.now().toString());
        }
        long next = nextRevision(context);
        revision.set(context, next);
        return RPCResult.of(next);
    }
}
