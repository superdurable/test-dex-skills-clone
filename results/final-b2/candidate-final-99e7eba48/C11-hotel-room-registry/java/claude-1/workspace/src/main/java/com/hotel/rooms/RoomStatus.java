package com.hotel.rooms;

import java.util.EnumSet;
import java.util.Set;

/** Live status of a room, with the allowed transitions. */
public enum RoomStatus {
    CLEAN_VACANT,
    OCCUPIED,
    NEEDS_CLEANING,
    OUT_OF_ORDER;

    public Set<RoomStatus> allowedNext() {
        return switch (this) {
            case CLEAN_VACANT -> EnumSet.of(OCCUPIED, NEEDS_CLEANING, OUT_OF_ORDER);
            case OCCUPIED -> EnumSet.of(NEEDS_CLEANING);
            case NEEDS_CLEANING -> EnumSet.of(CLEAN_VACANT, OUT_OF_ORDER);
            case OUT_OF_ORDER -> EnumSet.of(NEEDS_CLEANING);
        };
    }
}
