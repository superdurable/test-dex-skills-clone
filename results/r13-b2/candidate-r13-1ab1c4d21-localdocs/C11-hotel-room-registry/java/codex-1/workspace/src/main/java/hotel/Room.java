package hotel;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.Base64;

public record Room(String hotelCode, String roomNumber, String registrationNumber,
                   Status status, String rateClass, String housekeepingNotes,
                   String lastCleanedAt, KeyCardSetup keyCardSetup, long revision) {
    public enum Status {
        CLEAN_AND_VACANT, OCCUPIED, NEEDS_CLEANING, OUT_OF_ORDER
    }

    public record Id(String hotelCode, String roomNumber) {
        public Id {
            validateComponent(hotelCode, "hotelCode");
            validateComponent(roomNumber, "roomNumber");
        }

        public String flowId() {
            return "room-" + encode(hotelCode) + "." + encode(roomNumber);
        }

        private static String encode(String value) {
            return Base64.getUrlEncoder().withoutPadding().encodeToString(value.getBytes(StandardCharsets.UTF_8));
        }

        private static void validateComponent(String value, String field) {
            if (value == null || value.isBlank() || !StandardCharsets.UTF_8.newEncoder().canEncode(value)
                    || value.getBytes(StandardCharsets.UTF_8).length > 64 || value.indexOf(0) >= 0) {
                throw new IllegalArgumentException(field + " must be nonblank text of at most 64 UTF-8 bytes");
            }
        }
    }

    public record Register(String hotelCode, String roomNumber, Status status, String rateClass,
                           String housekeepingNotes, String lastCleanedAt) {
        public Register {
            new Id(hotelCode, roomNumber);
            validateDetails(status, rateClass, housekeepingNotes, lastCleanedAt);
        }

        public Id identity() {
            return new Id(hotelCode, roomNumber);
        }

        public Room withRegistrationNumber(String registrationNumber) {
            return new Room(hotelCode, roomNumber, registrationNumber, status, rateClass,
                    housekeepingNotes, lastCleanedAt, null, 1);
        }
    }

    public record KeyCardSetup(String setupId, String lockId, String encoderProfile) {}

    // An absent CleaningTime leaves the field alone. A present one with null clears it.
    public record CleaningTime(String value) {}

    public record Edit(long expectedRevision, Status status, String rateClass,
                       String housekeepingNotes, CleaningTime lastCleanedAt) {
        public Edit {
            if (expectedRevision < 1) {
                throw new IllegalArgumentException("expectedRevision must be a positive integer");
            }
            if (status == null && rateClass == null && housekeepingNotes == null && lastCleanedAt == null) {
                throw new IllegalArgumentException("include at least one field to change");
            }
            if (rateClass != null) {
                validateText(rateClass, "rateClass", 256, false);
            }
            if (housekeepingNotes != null) {
                validateText(housekeepingNotes, "housekeepingNotes", 8192, true);
            }
            if (lastCleanedAt != null) {
                validateCleaningTime(lastCleanedAt.value());
            }
        }
    }

    Room apply(Edit change) {
        return new Room(hotelCode, roomNumber, registrationNumber,
                change.status() == null ? status : change.status(),
                change.rateClass() == null ? rateClass : change.rateClass(),
                change.housekeepingNotes() == null ? housekeepingNotes : change.housekeepingNotes(),
                change.lastCleanedAt() == null ? lastCleanedAt : change.lastCleanedAt().value(),
                keyCardSetup, revision + 1);
    }

    Room withKeyCards(KeyCardSetup setup) {
        return new Room(hotelCode, roomNumber, registrationNumber, status, rateClass,
                housekeepingNotes, lastCleanedAt, setup, revision + 1);
    }

    private static void validateDetails(Status status, String rateClass, String notes, String cleanedAt) {
        if (status == null) {
            throw new IllegalArgumentException("status is required");
        }
        validateText(rateClass, "rateClass", 256, false);
        validateText(notes, "housekeepingNotes", 8192, true);
        validateCleaningTime(cleanedAt);
    }

    private static void validateText(String value, String field, int limit, boolean allowBlank) {
        if (value == null || (!allowBlank && value.isBlank()) || value.length() > limit
                || !StandardCharsets.UTF_8.newEncoder().canEncode(value) || value.indexOf(0) >= 0) {
            throw new IllegalArgumentException(field + " must contain valid text of at most " + limit + " characters");
        }
    }

    private static void validateCleaningTime(String value) {
        if (value != null) {
            try {
                Instant.parse(value);
            } catch (DateTimeParseException e) {
                throw new IllegalArgumentException("lastCleanedAt must be an ISO-8601 instant or null");
            }
        }
    }
}
