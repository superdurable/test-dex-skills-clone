package com.hotel.rooms;

/** Committed state of one room, read in one request. */
public record RoomSnapshot(
        String hotelCode,
        String roomNumber,
        String status,
        String rateClass,
        String housekeepingNotes,
        String lastCleanedAt,
        String keyCardResult,
        long revision) {}
