package com.hotel.rooms;

import java.util.Set;

public final class RoomStatus {
    public static final String CLEAN_VACANT = "CLEAN_VACANT";
    public static final String OCCUPIED = "OCCUPIED";
    public static final String NEEDS_CLEANING = "NEEDS_CLEANING";
    public static final String OUT_OF_ORDER = "OUT_OF_ORDER";
    public static final Set<String> ALL = Set.of(CLEAN_VACANT, OCCUPIED, NEEDS_CLEANING, OUT_OF_ORDER);

    private RoomStatus() {}
}
