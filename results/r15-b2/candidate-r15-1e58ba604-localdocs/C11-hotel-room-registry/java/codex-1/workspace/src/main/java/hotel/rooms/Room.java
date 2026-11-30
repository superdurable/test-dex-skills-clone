package hotel.rooms;

import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.regex.Pattern;

public record Room(
        String hotelCode,
        String roomNumber,
        Status status,
        String rateClass,
        String housekeepingNotes,
        String lastCleanedAt,
        String registrationNumber,
        KeyCardSetup keyCardSetup,
        long revision) {

    public enum Status {
        CLEAN_AND_VACANT, OCCUPIED, NEEDS_CLEANING, OUT_OF_ORDER
    }

    public record Details(Status status, String rateClass, String housekeepingNotes, String lastCleanedAt) {
        public Details {
            if (status == null || rateClass == null || rateClass.isBlank() || rateClass.length() > 128) {
                throw new IllegalArgumentException("A status and a rate class of up to 128 characters are required");
            }
            if (housekeepingNotes == null || housekeepingNotes.length() > 16_384) {
                throw new IllegalArgumentException("Housekeeping notes must be a string of up to 16384 characters");
            }
            validateSqlText(rateClass);
            validateSqlText(housekeepingNotes);
            if (lastCleanedAt != null) {
                try {
                    lastCleanedAt = Instant.parse(lastCleanedAt).toString();
                } catch (DateTimeParseException invalid) {
                    throw new IllegalArgumentException("lastCleanedAt must be an ISO-8601 instant or null", invalid);
                }
            }
        }
    }

    private static void validateSqlText(String value) {
        if (value.codePoints().anyMatch(cp -> cp == 0 || cp >= 0xD800 && cp <= 0xDFFF)) {
            throw new IllegalArgumentException("Room details must contain valid Unicode text without NUL");
        }
    }

    public record Identity(String hotelCode, String roomNumber) {
        private static final Pattern CODE = Pattern.compile("[A-Za-z0-9_-]{1,64}");

        public Identity {
            if (hotelCode == null || roomNumber == null
                    || !CODE.matcher(hotelCode).matches() || !CODE.matcher(roomNumber).matches()) {
                throw new IllegalArgumentException(
                        "Hotel code and room number must contain 1 to 64 letters, digits, hyphens or underscores");
            }
        }

        public String flowId() {
            // The separator is excluded from both identifiers.
            return "room." + hotelCode + "." + roomNumber;
        }
    }

    public record Registration(Identity identity, Details details) {
        public Registration {
            if (identity == null || details == null) {
                throw new IllegalArgumentException("Room identity and registration details are required");
            }
        }
    }

    public record Change(long expectedRevision, Details details) {
        public Change {
            if (expectedRevision < 1 || details == null) {
                throw new IllegalArgumentException("A positive expected revision and room details are required");
            }
        }
    }

    public record KeyCardSetup(String setupId, String lockId, String encoderProfile) {}

    static Room registered(Registration registration, String number) {
        Identity id = registration.identity();
        Details details = registration.details();
        return new Room(id.hotelCode(), id.roomNumber(), details.status(), details.rateClass(),
                details.housekeepingNotes(), details.lastCleanedAt(), number, null, 1);
    }

    Details details() {
        return new Details(status, rateClass, housekeepingNotes, lastCleanedAt);
    }

    Room withDetails(Details details) {
        return new Room(hotelCode, roomNumber, details.status(), details.rateClass(), details.housekeepingNotes(),
                details.lastCleanedAt(), registrationNumber, keyCardSetup, revision + 1);
    }

    Room withKeyCardSetup(KeyCardSetup setup) {
        return new Room(hotelCode, roomNumber, status, rateClass, housekeepingNotes, lastCleanedAt,
                registrationNumber, setup, revision + 1);
    }
}
