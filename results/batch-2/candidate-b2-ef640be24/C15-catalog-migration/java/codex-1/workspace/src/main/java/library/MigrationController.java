package library;

import io.superdurable.dex.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

/** The complete application boundary: start a migration and read its state. */
public final class MigrationController {
    public record State(String branch, String status, long read, long written) {}
    private final Client client;
    private final CatalogMigration flow;
    public MigrationController(Client client, CatalogMigration flow) { this.client = client; this.flow = flow; }
    public String start(String migrationNumber, String branch) {
        if (migrationNumber == null || migrationNumber.isBlank() || branch == null || branch.isBlank())
            throw new IllegalArgumentException("Migration number and branch are required");
        String id = flowId(migrationNumber);
        String requestId = hash(migrationNumber.length() + ":" + migrationNumber + branch.length() + ":" + branch);
        client.startFlow(flow, id, new CatalogMigration.Request(migrationNumber, branch),
                StartFlowOptions.newBuilder().idReusePolicy(IdReusePolicy.DISALLOW)
                        .requestId(requestId).ignoreAlreadyStarted(true).build());
        return id;
    }
    public State state(String migrationNumber) {
        AttributeValues values = client.getAttributes(flowId(migrationNumber), flow.branch, flow.status, flow.read, flow.written);
        return new State(values.get(flow.branch).orElse(null), values.get(flow.status).orElse("starting"),
                values.get(flow.read).orElse(0L), values.get(flow.written).orElse(0L));
    }
    public static String flowId(String migrationNumber) { return "catalog-migration-" + hash(migrationNumber); }
    private static String hash(String value) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8))); }
        catch (NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }
}
