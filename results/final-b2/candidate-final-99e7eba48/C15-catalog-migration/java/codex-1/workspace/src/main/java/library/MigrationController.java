package library;

import io.superdurable.dex.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;

/** Minimal application boundary: starting a migration and reading its state. */
public final class MigrationController {
    private final Client client;
    private final MigrationFlow flow;
    public record State(String branch, Long read, Long written, String status) {}
    public MigrationController(Client client, MigrationFlow flow) { this.client = client; this.flow = flow; }
    public static String flowId(String number) { return "migration-" + digest(number); }
    private static String digest(String value) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8))); }
        catch (NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
    }
    public String start(String number, String branch) {
        if (number == null || number.isBlank() || branch == null || branch.isBlank()) throw new IllegalArgumentException("number and branch are required");
        String id = flowId(number);
        String requestId = digest(number.length() + ":" + number + branch.length() + ":" + branch);
        client.startFlow(flow, id, new MigrationFlow.Request(number, branch), StartFlowOptions.newBuilder()
                .requestId(requestId).ignoreAlreadyStarted(true).idReusePolicy(IdReusePolicy.DISALLOW).build());
        return id;
    }
    public State state(String number) {
        String id = flowId(number);
        AttributeValues values = client.getAttributes(id, flow.branch, flow.read, flow.written);
        return new State(values.get(flow.branch).orElse(null), values.get(flow.read).orElse(null),
                values.get(flow.written).orElse(null), client.describeFlow(id).getStatus().toString());
    }
    public FlowResult waitForCompletion(String number, Duration timeout) { return client.waitForFlow(flowId(number), timeout); }
}
