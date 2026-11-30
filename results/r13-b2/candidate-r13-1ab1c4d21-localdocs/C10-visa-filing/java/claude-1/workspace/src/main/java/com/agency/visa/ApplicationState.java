package com.agency.visa;

/** What a caller or the traveler's screen sees. {@code revision} grows with every visible change. */
public record ApplicationState(
        String applicationNumber,
        String traveler,
        String stage,
        String checkStatus,
        String caseNumber,
        String pickupSlot,
        long revision,
        String flowStatus) {
}
