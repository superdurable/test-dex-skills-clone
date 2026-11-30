package visa;

import io.superdurable.dex.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;

/** Trusted application boundary; callers must authorize access to each application. */
public final class VisaController {
    private final Client client;
    private final VisaApplication flow;
    public VisaController(Client client, VisaApplication flow) { this.client = client; this.flow = flow; }
    public record Snapshot(VisaApplication.Application application, String status, String checkStatus, String caseNumber, String pickupSlot) {}
    public String start(VisaApplication.Application input) {
        if (input == null || input.applicationNumber() == null || input.applicationNumber().isBlank() || input.traveler() == null || input.traveler().isBlank() || input.documents() == null)
            throw new IllegalArgumentException("application number, traveler, and documents are required");
        String id = "visa-" + input.applicationNumber();
        // Length-prefix each field to avoid ambiguous request hashes.
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            add(digest, input.applicationNumber()); add(digest, input.traveler());
            for (String document : input.documents()) add(digest, document);
            String requestId = HexFormat.of().formatHex(digest.digest());
            client.startFlow(flow, id, input, StartFlowOptions.newBuilder().requestId(requestId)
                .ignoreAlreadyStarted(true).idReusePolicy(IdReusePolicy.DISALLOW)
                .timeout(Duration.ofDays(14)).timeoutPolicy(FlowTimeoutPolicy.HANDLER).build());
            return id;
        } catch (NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
    }
    private static void add(MessageDigest d, String value) {
        if (value == null) throw new IllegalArgumentException("document must not be null");
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        d.update(java.nio.ByteBuffer.allocate(4).putInt(bytes.length).array()); d.update(bytes);
    }
    public void choosePickup(String id, String slot) {
        client.invokeRPC(client.newRpcStub(VisaApplication.class, id)::choosePickup, new VisaApplication.Pickup(slot));
    }
    public Snapshot read(String id) {
        AttributeValues v = client.getAttributes(id, flow.application, flow.status, flow.checkStatus, flow.caseNumber, flow.pickupSlot);
        return new Snapshot(v.get(flow.application).orElse(null), v.get(flow.status).orElse(null), v.get(flow.checkStatus).orElse(null), v.get(flow.caseNumber).orElse(null), v.get(flow.pickupSlot).orElse(null));
    }
    public StreamMessage<String> nextCheckChange(String id, String resumeToken, Duration timeout) {
        return client.readStream(id, flow.checkChanges, resumeToken, timeout);
    }
}
