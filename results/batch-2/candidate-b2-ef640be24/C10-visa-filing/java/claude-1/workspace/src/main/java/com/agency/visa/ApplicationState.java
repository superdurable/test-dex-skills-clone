package com.agency.visa;

/** Current committed state, as read by anyone opening the application screen. */
public record ApplicationState(String applicationStatus, CheckStatus checkStatus, String caseNumber, String pickupSlot) {
}
