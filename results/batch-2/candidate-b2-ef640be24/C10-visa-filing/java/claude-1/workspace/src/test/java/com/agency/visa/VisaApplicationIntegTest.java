package com.agency.visa;

import com.agency.visa.VisaApplicationFlow.Traveler;
import com.agency.visa.VisaApplicationFlow.VisaApplicationRequest;
import com.agency.visa.VisaApplicationController.CheckStatusChange;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.util.List;
import java.util.Queue;
import java.util.UUID;
import java.util.concurrent.ConcurrentLinkedQueue;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Needs a running Dex Server: set DEX_ADDRESS (for example the address `dexcli dev` prints). */
class VisaApplicationIntegTest {
    private static final String ADDRESS = System.getenv().getOrDefault("DEX_ADDRESS", "127.0.0.1:8803");

    private static VisaApplicationRequest request(String number) {
        return new VisaApplicationRequest(number, new Traveler("Ada", "ada@example.com"), List.of("passport.pdf"));
    }

    @Test
    void approvedCheckStreamsEachChangeThenPickupSlotCompletes() throws Exception {
        Queue<CheckStatus> script = new ConcurrentLinkedQueue<>(
                List.of(CheckStatus.RECEIVED, CheckStatus.IN_REVIEW, CheckStatus.APPROVED));
        ConsulatePortal portal = new FixedConsulatePortal() {
            private CheckStatus last = CheckStatus.RECEIVED;

            @Override
            public CheckStatus lookupCheckStatus(String caseNumber, Duration timeout) {
                // Fixed script: advance only when the Flow asked again after the last reading.
                CheckStatus next = script.peek();
                if (next == last && script.size() > 1) {
                    script.poll();
                    next = script.peek();
                }
                last = next;
                return next;
            }
        };
        String number = "T-" + UUID.randomUUID();
        try (VisaApplicationApp app = VisaApplicationApp.start(ADDRESS, "build/test-cache-1", portal,
                new FixedNotifications())) {
            VisaApplicationController c = app.controller();
            c.startApplication(request(number));
            c.startApplication(request(number)); // repeat start is harmless

            String token = null;
            CheckStatus seen = null;
            while (seen != CheckStatus.APPROVED) {
                CheckStatusChange change = c.awaitCheckStatusChange(number, token, Duration.ofSeconds(60)).orElseThrow();
                token = change.resumeToken();
                seen = change.status();
            }
            // The stream notice is written during the step; the state commits when the step ends.
            for (int i = 0; i < 30 && !VisaApplicationFlow.APPROVED.equals(
                    c.getApplicationState(number).orElseThrow().applicationStatus()); i++) {
                Thread.sleep(500);
            }
            assertEquals(CheckStatus.APPROVED, c.getApplicationState(number).orElseThrow().checkStatus());
            assertEquals(PickupSlotOutcome.ACCEPTED, c.choosePickupSlot(number, "2026-12-01T10:00"));
            assertEquals(PickupSlotOutcome.NOT_AWAITING_SLOT, c.choosePickupSlot(number, "2026-12-02T10:00"));
            ApplicationState state = null;
            for (int i = 0; i < 30; i++) {
                state = c.getApplicationState(number).orElseThrow();
                if (VisaApplicationFlow.PICKUP_SCHEDULED.equals(state.applicationStatus())) {
                    break;
                }
                Thread.sleep(500);
            }
            assertEquals(VisaApplicationFlow.PICKUP_SCHEDULED, state.applicationStatus());
            assertEquals("2026-12-01T10:00", state.pickupSlot());
        }
    }

    @Test
    void submissionRefusedFiveTimesIsRecordedAndStaffNotified() throws Exception {
        int[] tries = {0};
        Queue<String> staff = new ConcurrentLinkedQueue<>();
        ConsulatePortal portal = new FixedConsulatePortal() {
            @Override
            public String submitApplication(String reference, VisaApplicationRequest r, Duration timeout) {
                tries[0]++;
                throw new IllegalStateException("portal refused");
            }
        };
        Notifications notifications = new FixedNotifications() {
            @Override
            public void notifyStaff(String key, String message) {
                staff.add(key);
            }
        };
        String number = "T-" + UUID.randomUUID();
        try (VisaApplicationApp app = VisaApplicationApp.start(ADDRESS, "build/test-cache-2", portal, notifications)) {
            VisaApplicationController c = app.controller();
            c.startApplication(request(number));
            ApplicationState state = null;
            for (int i = 0; i < 120; i++) {
                state = c.getApplicationState(number).orElseThrow();
                if (VisaApplicationFlow.SUBMISSION_FAILED.equals(state.applicationStatus())) {
                    break;
                }
                Thread.sleep(500);
            }
            assertEquals(VisaApplicationFlow.SUBMISSION_FAILED, state.applicationStatus());
            assertEquals(5, tries[0]);
            assertTrue(staff.size() >= 1);
        }
    }
}
