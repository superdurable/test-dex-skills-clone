package example.hotelrooms;

import java.time.Duration;

/** Fake key-card system with a fixed result; a real setup takes several minutes. */
public class FakeKeyCardService {
    /** The key-card result added to the room record. */
    public static class KeyCardSetup {
        public String reference;
        public String lockId;
        public String encoderProfile;

        public KeyCardSetup() {
        }

        public KeyCardSetup(final String reference, final String lockId, final String encoderProfile) {
            this.reference = reference;
            this.lockId = lockId;
            this.encoderProfile = encoderProfile;
        }
    }

    /**
     * Sets up the room's door lock and card encoder; a repeated reference returns the same result.
     * The call blocks, so Dex cancellation cannot reach it; {@code timeout} is the client timeout a
     * real HTTP client would apply.
     */
    public KeyCardSetup setUpRoomKeyCards(
            final String reference, final String hotelCode, final String roomNumber, final Duration timeout) {
        System.out.printf("key-card setup for %s/%s [%s] timeout=%s%n", hotelCode, roomNumber, reference, timeout);
        return new KeyCardSetup(reference, "LOCK-" + hotelCode + "-" + roomNumber, "standard-guest");
    }
}
