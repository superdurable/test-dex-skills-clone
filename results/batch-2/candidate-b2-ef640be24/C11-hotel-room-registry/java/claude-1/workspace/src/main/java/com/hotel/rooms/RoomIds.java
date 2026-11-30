package com.hotel.rooms;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.regex.Pattern;

/** Identity rules. The Flow ID format is also the Attribute Store row key: see config/. */
public final class RoomIds {
    private static final Pattern PART = Pattern.compile("[A-Za-z0-9_-]{1,32}");

    private RoomIds() {}

    public static String requirePart(String name, String value) {
        if (value == null || !PART.matcher(value).matches()) {
            throw new IllegalArgumentException(name + " must match [A-Za-z0-9_-]{1,32}");
        }
        return value;
    }

    /** hotel code and room number joined by "." (neither part can contain '.'). */
    public static String flowId(String hotelCode, String roomNumber) {
        return requirePart("hotelCode", hotelCode) + "." + requirePart("roomNumber", roomNumber);
    }

    /** Request ID bound to the complete registration request. */
    public static String registrationRequestId(RegisterRoomRequest r) {
        StringBuilder canonical = new StringBuilder();
        for (String field : new String[] {
            r.hotelCode(), r.roomNumber(), r.status(), r.rateClass(), r.housekeepingNotes(), r.lastCleanedAt()
        }) {
            canonical.append(field == null ? "-1" : field.length()).append(':');
            if (field != null) {
                canonical.append(field);
            }
            canonical.append('|');
        }
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(canonical.toString().getBytes(StandardCharsets.UTF_8));
            return "register-room-" + HexFormat.of().formatHex(digest);
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }
}
