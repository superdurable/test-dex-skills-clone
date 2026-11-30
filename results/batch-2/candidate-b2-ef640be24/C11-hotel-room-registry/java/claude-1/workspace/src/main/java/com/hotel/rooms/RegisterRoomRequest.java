package com.hotel.rooms;

/** Details of a new room. Also the Flow's start input. lastCleanedAt is ISO-8601 or null. */
public record RegisterRoomRequest(
        String hotelCode,
        String roomNumber,
        String status,
        String rateClass,
        String housekeepingNotes,
        String lastCleanedAt) {}
