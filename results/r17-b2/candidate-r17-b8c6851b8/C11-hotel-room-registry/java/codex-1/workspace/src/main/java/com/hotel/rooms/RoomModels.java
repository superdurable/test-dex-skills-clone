package com.hotel.rooms;

import java.time.Instant;

public final class RoomModels {
    private RoomModels() {}

    public enum Status { CLEAN_AND_VACANT, OCCUPIED, NEEDS_CLEANING, OUT_OF_ORDER }

    public record RoomId(String hotelCode, String roomNumber) {
        public RoomId {
            checkId(hotelCode, "hotelCode");
            checkId(roomNumber, "roomNumber");
        }

        public String flowId() {
            return "room-" + hotelCode + "." + roomNumber;
        }

        private static void checkId(String value, String field) {
            if (value == null || !value.matches("[A-Za-z0-9_-]{1,64}")) {
                throw new IllegalArgumentException(field + " must contain 1–64 letters, digits, underscores or hyphens");
            }
        }
    }

    public record Details(Status status, String rateClass, String housekeepingNotes, String lastCleanedAt) {
        public Details {
            if (status == null) throw new IllegalArgumentException("status is required");
            rateClass = validateRateClass(rateClass);
            housekeepingNotes = validateNotes(housekeepingNotes == null ? "" : housekeepingNotes);
            lastCleanedAt = normalizeTimestamp(lastCleanedAt);
        }
    }

    public record Registration(RoomId room, Details details) {}

    public record KeyCardSetup(String setupId, String lockId, String encoderProfile) {}

    public record RoomState(String hotelCode, String roomNumber, long revision, Status status,
                            String rateClass, String housekeepingNotes, String lastCleanedAt,
                            String registrationNumber, KeyCardSetup keyCardSetup) {}

    public record Change(long expectedRevision, Status status, String rateClass, String housekeepingNotes,
                         boolean setLastCleanedAt, String lastCleanedAt) {
        public Change {
            if (expectedRevision < 1) throw new IllegalArgumentException("expectedRevision must be positive");
            if (status == null && rateClass == null && housekeepingNotes == null && !setLastCleanedAt) {
                throw new IllegalArgumentException("Supply at least one room field to change");
            }
            if (rateClass != null) validateRateClass(rateClass);
            if (housekeepingNotes != null) validateNotes(housekeepingNotes);
            lastCleanedAt = normalizeTimestamp(lastCleanedAt);
        }
    }

    public enum EditStatus { APPLIED, STALE_REVISION, REGISTRATION_PENDING }

    public record EditResult(EditStatus status, long revision) {}

    private static String validateRateClass(String value) {
        if (value == null || value.isBlank() || value.length() > 100 || value.indexOf(0) >= 0) {
            throw new IllegalArgumentException("rateClass must be nonblank and at most 100 characters");
        }
        return value;
    }

    private static String validateNotes(String value) {
        if (value.length() > 8_000 || value.indexOf(0) >= 0) {
            throw new IllegalArgumentException("housekeepingNotes must be at most 8000 characters and contain no NUL");
        }
        return value;
    }

    private static String normalizeTimestamp(String value) {
        if (value == null) return null;
        try {
            return Instant.parse(value).toString();
        } catch (java.time.format.DateTimeParseException malformed) {
            throw new IllegalArgumentException("lastCleanedAt must be an ISO-8601 timestamp", malformed);
        }
    }
}
