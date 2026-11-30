package com.hotel.rooms;

/** Start input and the details that identify a registration request. */
public record RoomRegistration(String hotelCode, String roomNumber, String rateClass,
                               String status, String housekeepingNotes) {
    public RoomRegistration {
        if (status == null || status.isBlank()) status = RoomStatus.CLEAN_VACANT;
        if (housekeepingNotes == null) housekeepingNotes = "";
    }
}
