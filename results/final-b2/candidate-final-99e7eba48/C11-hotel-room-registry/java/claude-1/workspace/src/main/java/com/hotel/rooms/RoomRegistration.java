package com.hotel.rooms;

/** Details a manager supplies when registering a room. Also the start input of RoomFlow. */
public record RoomRegistration(String hotelCode, String roomNumber, String rateClass, String housekeepingNotes) {
    public RoomRegistration {
        if (hotelCode == null || !hotelCode.matches("[A-Za-z0-9]+")) {
            throw new IllegalArgumentException("hotelCode must be letters and digits only");
        }
        if (roomNumber == null || !roomNumber.matches("[A-Za-z0-9_-]+")) {
            throw new IllegalArgumentException("roomNumber must be letters, digits, '_' or '-'");
        }
        if (rateClass == null || rateClass.isBlank()) {
            throw new IllegalArgumentException("rateClass is required");
        }
        if (housekeepingNotes == null) {
            housekeepingNotes = "";
        }
        if (housekeepingNotes.length() > RoomFlow.MAX_NOTES) {
            throw new IllegalArgumentException("housekeepingNotes too long");
        }
    }
}
