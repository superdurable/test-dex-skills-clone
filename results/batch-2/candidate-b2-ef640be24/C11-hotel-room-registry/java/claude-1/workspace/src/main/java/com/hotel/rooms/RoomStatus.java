package com.hotel.rooms;

/** Live status of a room. The stored value is the enum name. */
public enum RoomStatus {
    CLEAN_VACANT,
    OCCUPIED,
    NEEDS_CLEANING,
    OUT_OF_ORDER;

    public static RoomStatus parse(String value) {
        if (value == null) {
            throw new IllegalArgumentException("status is required");
        }
        try {
            return valueOf(value.trim());
        } catch (IllegalArgumentException unknown) {
            throw new IllegalArgumentException("unknown status: " + value);
        }
    }
}
