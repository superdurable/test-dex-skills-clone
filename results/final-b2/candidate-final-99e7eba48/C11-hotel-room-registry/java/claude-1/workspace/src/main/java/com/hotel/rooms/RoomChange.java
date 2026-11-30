package com.hotel.rooms;

/**
 * One change to a room. Null fields stay unchanged. {@code expectedRevision} is the revision the
 * person last saw; a mismatch means someone else changed the room first.
 * {@code cleanedAt} (RFC 3339) is required when moving to CLEAN_VACANT and is supplied by the
 * caller because RPC handlers never read the wall clock.
 */
public record RoomChange(
        long expectedRevision, RoomStatus status, String rateClass, String housekeepingNotes, String cleanedAt) {}
