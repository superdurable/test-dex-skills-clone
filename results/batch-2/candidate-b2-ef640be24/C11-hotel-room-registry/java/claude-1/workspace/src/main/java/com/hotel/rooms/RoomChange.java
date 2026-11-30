package com.hotel.rooms;

/**
 * A change made from a device. expectedRevision is the revision the person was looking at.
 * Null fields are left unchanged. Moving to CLEAN_VACANT requires lastCleanedAt (ISO-8601).
 */
public record RoomChange(
        Long expectedRevision,
        String status,
        String rateClass,
        String housekeepingNotes,
        String lastCleanedAt) {}
