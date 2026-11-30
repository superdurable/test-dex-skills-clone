package com.agency.visa;

import java.util.List;

/** Wire types. Field names are durable: open Flows decode them. */
public final class Dtos {
    private Dtos() {}

    public record StartRequest(String applicationNumber, String traveler, List<String> documents) {}

    /** Input of the polling steps. round counts lookups; overdue is set once "check overdue" is recorded. */
    public record PollInput(String caseNumber, int round, boolean overdue) {}

    public record StatusView(
            String applicationNumber,
            String traveler,
            String applicationStatus,
            String checkStatus,
            String caseNumber,
            String pickupSlot,
            Long revision,
            String flowStatus) {}
}
