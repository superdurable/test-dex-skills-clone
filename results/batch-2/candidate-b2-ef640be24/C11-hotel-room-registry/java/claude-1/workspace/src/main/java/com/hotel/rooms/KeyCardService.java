package com.hotel.rooms;

/** The key-card system. Takes minutes in production. Must be idempotent per idempotencyKey. */
public interface KeyCardService {
    String provisionRoom(String idempotencyKey, String hotelCode, String roomNumber);
}
