package com.agency.visa;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.time.Duration;
import java.util.Optional;

/** Starts applications, triggers the traveler action, and reads state. No business rules live here. */
public final class VisaController {
    public record ApplicationState(
            String applicationNumber, String applicationStatus, String caseNumber,
            String checkStatus, String pickupSlot) {}

    public record CheckStatusUpdate(String status, String resumeToken) {}

    private final Client client;
    private final VisaApplicationFlow flow;

    public VisaController(Client client, VisaApplicationFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public static String flowId(String applicationNumber) {
        return "visa-" + applicationNumber;
    }

    /** Idempotent: repeating the call with the same application number is the same start. */
    public String start(VisaApplicationFlow.ApplicationRequest request) {
        String flowId = flowId(request.applicationNumber());
        return client.startFlow(flow, flowId, request,
                flow.startOptions(flowId + "-start")
                        .addAttribute(flow.traveler, request.traveler())
                        .build());
    }

    /** The traveler picks a pickup slot. Rejected by the Flow unless the application is approved. */
    public void choosePickupSlot(String applicationNumber, String slot) {
        VisaApplicationFlow stub = client.newRpcStub(VisaApplicationFlow.class, flowId(applicationNumber));
        client.invokeRPC(stub::choosePickupSlot, slot);
    }

    /** Current state, for anyone opening the screen later. Empty when the application is unknown. */
    public Optional<ApplicationState> getState(String applicationNumber) {
        try {
            AttributeValues v = client.getAttributes(flowId(applicationNumber),
                    flow.applicationStatus, flow.caseNumber, flow.checkStatus, flow.pickupSlot);
            return Optional.of(new ApplicationState(applicationNumber,
                    v.get(flow.applicationStatus).orElse(null),
                    v.get(flow.caseNumber).orElse(null),
                    v.get(flow.checkStatus).orElse(null),
                    v.get(flow.pickupSlot).orElse(null)));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    /**
     * Live check status changes. Pass an empty token first, then the returned token. Blocks up to
     * the wait; returns empty when no change arrived. Read getState first for the current value.
     */
    public Optional<CheckStatusUpdate> nextCheckStatusChange(String applicationNumber, String resumeToken, Duration wait) {
        try {
            StreamMessage<String> m = client.readStream(
                    flowId(applicationNumber), flow.checkStatusChanges, resumeToken, wait);
            return Optional.of(new CheckStatusUpdate(m.getValue(), m.getResumeToken()));
        } catch (LongPollTimeoutException none) {
            return Optional.empty();
        }
    }
}
