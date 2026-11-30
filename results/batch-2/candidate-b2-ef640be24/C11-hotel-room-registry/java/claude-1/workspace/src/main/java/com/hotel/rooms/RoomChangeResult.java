package com.hotel.rooms;

/** Outcome of an RPC change. outcome is APPLIED, STALE_REVISION or INVALID. */
public record RoomChangeResult(String outcome, long revision, String message) {
    public static final String APPLIED = "APPLIED";
    public static final String STALE_REVISION = "STALE_REVISION";
    public static final String INVALID = "INVALID";
}
