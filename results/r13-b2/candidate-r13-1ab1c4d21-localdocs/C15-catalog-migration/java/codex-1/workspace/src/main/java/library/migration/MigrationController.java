package library.migration;

import io.superdurable.dex.Client;
import io.superdurable.dex.FlowResult;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import library.migration.CatalogMigration.Counts;
import library.migration.CatalogMigration.ExportStatus;
import library.migration.CatalogMigration.Migration;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

public final class MigrationController {
    public record Started(String flowId, String runId) {}

    public record Status(String migrationNumber, String branchId, String runId, FlowStatus status,
                         ExportStatus exportStatus, int recordsRead, int recordsWritten) {}

    public record Completion(Status state, Counts result, String error) {}

    private final Client client;
    private final CatalogMigration flow;

    public MigrationController(Client client, CatalogMigration flow) {
        this.client = client;
        this.flow = flow;
    }

    public Started start(String migrationNumber, String branchId) {
        String flowId = flowId(migrationNumber);
        if (branchId.isBlank()) {
            throw new IllegalArgumentException("Branch ID must be nonblank");
        }
        var options = StartFlowOptions.newBuilder()
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .requestId("start-" + digest(branchId))
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.migration, new Migration(migrationNumber, branchId))
                .addAttribute(flow.recordsRead, 0)
                .addAttribute(flow.recordsWritten, 0)
                .addAttribute(flow.exportStatus, ExportStatus.READING)
                .build();
        return new Started(flowId, client.startFlow(flow, flowId, null, options));
    }

    public Status status(String migrationNumber) {
        String flowId = flowId(migrationNumber);
        var info = client.describeFlow(flowId);
        var values = client.getAttributes(flowId, flow.migration, flow.exportStatus,
                flow.recordsRead, flow.recordsWritten);
        Migration migration = values.get(flow.migration).orElseThrow();
        return new Status(migration.migrationNumber(), migration.branchId(), info.getRunId(), info.getStatus(),
                values.get(flow.exportStatus).orElseThrow(), values.get(flow.recordsRead).orElseThrow(),
                values.get(flow.recordsWritten).orElseThrow());
    }

    public Completion awaitCompletion(String migrationNumber) {
        FlowResult result = client.waitForFlow(flowId(migrationNumber));
        Counts counts = result.getStatus() == FlowStatus.COMPLETED ? result.getSingleOutput(Counts.class) : null;
        return new Completion(status(migrationNumber), counts, result.getErrorMessage());
    }

    private static String flowId(String migrationNumber) {
        if (!migrationNumber.matches("[A-Za-z0-9._-]{1,100}")) {
            throw new IllegalArgumentException("Migration number must have 1 to 100 letters, digits, dots, underscores or dashes");
        }
        return "catalog-migration-" + migrationNumber;
    }

    private static String digest(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }
}
