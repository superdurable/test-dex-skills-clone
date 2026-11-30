package visa;

import io.superdurable.dex.*;
import java.time.Duration;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import com.fasterxml.jackson.databind.ObjectMapper;

/** Minimal trusted boundary; callers must authenticate and authorize travelers externally. */
public final class VisaController {
    private final Client client; private final VisaFlow flow;
    public VisaController(Client client, VisaFlow flow) { this.client=client; this.flow=flow; }
    public String start(VisaFlow.Application a) throws Exception {
        if (a == null || a.applicationNumber() == null || a.applicationNumber().isBlank() || a.traveler() == null || a.traveler().isBlank() || a.documents() == null) throw new IllegalArgumentException("application number, traveler and documents required");
        String id="visa-"+a.applicationNumber();
        String request=HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(new ObjectMapper().writeValueAsString(a).getBytes(StandardCharsets.UTF_8)));
        return client.startFlow(flow,id,a,StartFlowOptions.newBuilder().requestId(request).ignoreAlreadyStarted(true).idReusePolicy(IdReusePolicy.DISALLOW).timeout(Duration.ofDays(14)).timeoutPolicy(FlowTimeoutPolicy.HANDLER).build());
    }
    public void choosePickupSlot(String applicationNumber,String slot) { client.invokeRPC(client.newRpcStub(VisaFlow.class,"visa-"+applicationNumber)::choosePickupSlot,slot); }
    public AttributeValues read(String applicationNumber) { return client.getAttributes("visa-"+applicationNumber,flow.application,flow.status,flow.checkStatus,flow.caseNumber,flow.pickupSlot); }
    public StreamMessage<String> nextCheckChange(String applicationNumber,String token,Duration timeout) { return client.readStream("visa-"+applicationNumber,flow.changes,token,timeout); }
}
