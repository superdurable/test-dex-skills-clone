package com.hotel.rooms;

/** Small wire types shared by the Flow, its Steps and the controller. */
public final class Dtos {
    private Dtos() {}

    /** Passed from the registration-number Step to the Step that saves the record. */
    public record RegisteredRoom(RoomRegistration details, String registrationNumber) {}

    /** Input of the key-card Steps. */
    public record KeyCardRequest(String hotelCode, String roomNumber) {}

    public record KeyCardResult(String setupId, String lockId, String encoderProfile) {}

    /**
     * One change to a room. Every field is optional; only the given ones change.
     * expectedRevision, when given, makes the change fail as STALE if the room moved on.
     */
    public record RoomChange(String status, String rateClass, String appendNote,
                             Boolean markCleaned, Long expectedRevision) {}

    /** applied=false carries a reason: STALE, ROOM_NOT_READY, INVALID_STATUS, ROOM_OCCUPIED, EMPTY_CHANGE. */
    public record RoomChangeResult(boolean applied, String reason, long revision) {}

    public record KeyCardView(String state, String setupId, String lockId, String encoderProfile) {}

    public record RoomView(String hotelCode, String roomNumber, String status, String rateClass,
                           String housekeepingNotes, String lastCleanedAt, String registrationNumber,
                           long revision, KeyCardView keyCard) {}
}
