package com.hotel.rooms;

/** External key-card system. Takes minutes in production; must be idempotent on the key. */
public interface KeyCardService {
    String provision(String idempotencyKey, String hotelCode, String roomNumber);

    /** Stand-in that returns a fixed result without calling anything. */
    static KeyCardService fixed() {
        return (key, hotel, room) -> "KEYCARDS_READY";
    }
}
