package example.hotelrooms;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.Locale;

/** Fake property management system with a fixed result; a real call answers within a few seconds. */
public class FakePropertyManagementSystem {
    /**
     * Issues the room's registration number; a repeated reference returns the same number.
     * The call blocks, so Dex cancellation cannot reach it; {@code timeout} is the client timeout a
     * real HTTP client would apply.
     */
    public String issueRoomRegistrationNumber(
            final String reference, final String hotelCode, final String roomNumber, final Duration timeout) {
        System.out.printf(
                "property system registration for %s/%s [%s] timeout=%s%n", hotelCode, roomNumber, reference, timeout);
        try {
            final byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(reference.getBytes(StandardCharsets.UTF_8));
            return "PMS-" + HexFormat.of().formatHex(digest).substring(0, 10).toUpperCase(Locale.ROOT);
        } catch (final NoSuchAlgorithmException missing) {
            throw new IllegalStateException("SHA-256 is unavailable", missing);
        }
    }
}
