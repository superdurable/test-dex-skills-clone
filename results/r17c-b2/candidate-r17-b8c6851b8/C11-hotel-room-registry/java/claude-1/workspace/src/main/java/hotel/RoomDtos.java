package hotel;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

/** Wire types shared by the Flow, its RPCs and the controller. */
public final class RoomDtos {
    private RoomDtos() {}

    public static final java.util.Set<String> STATUSES =
            java.util.Set.of("CLEAN_VACANT", "OCCUPIED", "NEEDS_CLEANING", "OUT_OF_ORDER");

    /** Registration details; also the start input of RoomFlow. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record RegisterRoom(String hotelCode, String roomNumber, String rateClass,
                               String housekeepingNotes, String status) {}

    /** Details plus the registration number, passed between the registration Steps. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Registered(RegisterRoom details, String registrationNumber) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record KeyCardResult(String setupId, String lockId, String encoderProfile) {}

    /** Partial change: null fields stay as they are. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record ChangeRoom(String status, String rateClass, String housekeepingNotes, String lastCleanedAt) {}

    public record RoomView(String hotelCode, String roomNumber, String status, String rateClass,
                           String housekeepingNotes, String lastCleanedAt, String registrationNumber,
                           String keyCardStatus, KeyCardResult keyCard, long revision) {}
}
