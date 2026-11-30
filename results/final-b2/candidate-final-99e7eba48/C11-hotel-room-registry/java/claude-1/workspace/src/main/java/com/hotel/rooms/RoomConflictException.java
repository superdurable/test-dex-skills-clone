package com.hotel.rooms;

/** Registering a room that exists with different details. */
public class RoomConflictException extends RuntimeException {
    public RoomConflictException(String message) {
        super(message);
    }
}
