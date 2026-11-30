package com.hotel.rooms;

/** Result of an RPC change. STALE means "someone else changed the room, reload and try again". */
public record ChangeResult(Outcome outcome, long revision, String message) {
    public enum Outcome { APPLIED, STALE, REJECTED }
}
