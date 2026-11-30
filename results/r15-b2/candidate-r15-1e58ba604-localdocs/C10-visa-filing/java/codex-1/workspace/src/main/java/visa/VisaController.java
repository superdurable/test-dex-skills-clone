package visa;

import io.superdurable.dex.AttributeMatch;
import io.superdurable.dex.Client;
import io.superdurable.dex.WaitForAttributeOptions;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;

final class VisaController {
    private final Client client;
    private final VisaApplicationFlow flow;

    VisaController(Client client, VisaApplicationFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    String start(VisaApplicationFlow.Application application, String requestId) {
        VisaApplicationFlow.requireText(requestId, "Idempotency-Key");
        return client.startFlow(flow, flowId(application.applicationNumber()), application,
                flow.startOptions(application, requestId));
    }

    VisaApplicationFlow.State read(String applicationNumber) {
        return client.getAttributes(flowId(applicationNumber), flow.state).get(flow.state).orElseThrow();
    }

    VisaApplicationFlow.PickupResult selectPickup(String applicationNumber, String slot) {
        VisaApplicationFlow.requireText(slot, "slot");
        String id = flowId(applicationNumber);
        var stub = client.newRpcStub(VisaApplicationFlow.class, id);
        try {
            return client.invokeRPC(stub::selectPickup, slot);
        } catch (FlowClosingException | FlowNotActiveOrNotFoundException closed) {
            var current = read(applicationNumber);
            if (current.pickupSlot != null) {
                return current.pickupSlot.equals(slot) ? VisaApplicationFlow.PickupResult.ACCEPTED
                        : VisaApplicationFlow.PickupResult.SLOT_ALREADY_SELECTED;
            }
            return "expired".equals(current.status) ? VisaApplicationFlow.PickupResult.DEADLINE_PASSED
                    : VisaApplicationFlow.PickupResult.NOT_APPROVED;
        }
    }

    void waitForChange(String applicationNumber, long revision, Duration timeout) {
        client.waitForAttributeMatch(flowId(applicationNumber), flow.revision, AttributeMatch.greaterThan(revision),
                WaitForAttributeOptions.newBuilder().requestTimeout(timeout).build());
    }

    static String flowId(String applicationNumber) {
        VisaApplicationFlow.requireText(applicationNumber, "applicationNumber");
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(applicationNumber.getBytes(StandardCharsets.UTF_8));
            return "visa-" + HexFormat.of().formatHex(digest);
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }
}
