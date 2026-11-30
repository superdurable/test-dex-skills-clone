package com.agency.visa;

import com.agency.visa.VisaApplicationFlow.VisaApplicationRequest;

import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.FlowTimeoutHandlerOptions;
import io.superdurable.dex.FlowTimeoutPolicy;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.StreamMessage;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.LongPollTimeoutException;
import io.superdurable.dex.exceptions.RequestTimeoutException;
import io.superdurable.dex.exceptions.RpcLockConflictException;

import java.time.Duration;
import java.util.Optional;

/**
 * Service boundary: starts applications, triggers the traveler's action, and reads state.
 * Flow IDs derive from the application number, so every call needs only that number.
 */
public class VisaApplicationController {
    /** One check status change and the token to resume reading after it. */
    public record CheckStatusChange(CheckStatus status, String resumeToken) {
    }

    private final Client client;
    private final VisaApplicationFlow flow;

    public VisaApplicationController(Client client, VisaApplicationFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    static String flowId(String applicationNumber) {
        return "visa-application-" + applicationNumber;
    }

    /**
     * Starts the application. Safe to repeat for the same application number: a repeat is the
     * same request and changes nothing. Returns the Flow ID.
     */
    public String startApplication(VisaApplicationRequest request) {
        String flowId = flowId(request.applicationNumber());
        client.startFlow(flow, flowId, request, StartFlowOptions.newBuilder()
                .requestId(flowId + "-start")
                .ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .timeout(VisaApplicationFlow.APPLICATION_DEADLINE)
                .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .methodTimeout(Duration.ofMinutes(1))
                        .retry(RetryPolicy.newBuilder()
                                .initialInterval(Duration.ofSeconds(5))
                                .backoffCoefficient(2.0)
                                .maximumAttempts(5)
                                .build())
                        .addLock(AttributeLock.of(flow.applicationStatus))
                        .build())
                .addAttribute(flow.traveler, request.traveler())
                .build());
        return flowId;
    }

    /** User action: the traveler picks the passport pickup slot. */
    public PickupSlotOutcome choosePickupSlot(String applicationNumber, String slot) {
        VisaApplicationFlow stub = client.newRpcStub(VisaApplicationFlow.class, flowId(applicationNumber));
        try {
            // The RPC is idempotent (only the first accepted call changes state), so a short
            // lock conflict with a finishing Step can be retried.
            for (int attempt = 1; ; attempt++) {
                try {
                    return client.invokeRPC(stub::choosePickupSlot, slot);
                } catch (RpcLockConflictException conflict) {
                    if (attempt == 3) {
                        throw conflict;
                    }
                    Thread.sleep(200L * attempt);
                }
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(interrupted);
        } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException closedOrMissing) {
            return PickupSlotOutcome.NOT_AWAITING_SLOT;
        }
    }

    /** Current committed state, for anyone opening the screen. Empty if the application is unknown. */
    public Optional<ApplicationState> getApplicationState(String applicationNumber) {
        try {
            AttributeValues values = client.getAttributes(flowId(applicationNumber),
                    flow.applicationStatus, flow.checkStatus, flow.caseNumber, flow.pickupSlot);
            return Optional.of(new ApplicationState(
                    values.get(flow.applicationStatus).orElse(null),
                    values.get(flow.checkStatus).orElse(null),
                    values.get(flow.caseNumber).orElse(null),
                    values.get(flow.pickupSlot).orElse(null)));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    /**
     * Live feed for the application screen. Open the screen with {@link #getApplicationState}
     * for the current status, then call this in a loop, passing back the previous resume token
     * (null at first), to receive each later change as it happens. The stream is best effort and
     * replays from the start for a null token; the state read is the authority. Empty means
     * nothing changed within the wait.
     */
    public Optional<CheckStatusChange> awaitCheckStatusChange(String applicationNumber, String resumeToken,
                                                              Duration wait) {
        try {
            StreamMessage<CheckStatus> message = client.readStream(flowId(applicationNumber),
                    flow.checkStatusChanges, resumeToken == null ? "" : resumeToken, wait);
            return Optional.of(new CheckStatusChange(message.getValue(), message.getResumeToken()));
        } catch (LongPollTimeoutException | RequestTimeoutException noChange) {
            return Optional.empty();
        }
    }
}
