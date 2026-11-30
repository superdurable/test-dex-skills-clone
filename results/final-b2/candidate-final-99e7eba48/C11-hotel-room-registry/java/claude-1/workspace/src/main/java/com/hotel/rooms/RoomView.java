package com.hotel.rooms;

/** Latest committed state of a room. keycardResult is null until key-card setup has finished. */
public record RoomView(
        String hotelCode,
        String roomNumber,
        RoomStatus status,
        String rateClass,
        String housekeepingNotes,
        String lastCleanedAt,
        String keycardResult,
        long revision) {}
