package library.migration;

import io.superdurable.dex.Client;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

public final class MigrationController {
    private final Client client;
    private final CatalogMigration flow;

    public MigrationController(Client client, CatalogMigration flow) {
        this.client = client;
        this.flow = flow;
    }

    public Accepted start(String migrationNumber, String branchId) {
        var request = new CatalogMigration.Request(migrationNumber, branchId);
        String flowId = flowId(migrationNumber);
        var options = StartFlowOptions.newBuilder()
                .requestId("start-" + digest(branchId))
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.migration, request)
                .addAttribute(flow.recordsRead, 0)
                .addAttribute(flow.recordsWritten, 0)
                .addAttribute(flow.exportFinished, false)
                .build();
        try {
            return new Accepted(flowId, client.startFlow(flow, flowId, request, options));
        } catch (FlowAlreadyStartedException conflict) {
            throw new IllegalArgumentException("Migration " + migrationNumber + " already identifies a different branch",
                    conflict);
        }
    }

    public Progress status(String migrationNumber) {
        String flowId = flowId(migrationNumber);
        var info = client.describeFlow(flowId);
        var values = client.getAttributes(flowId,
                flow.migration, flow.recordsRead, flow.recordsWritten, flow.exportFinished);
        var request = values.get(flow.migration).orElseThrow();
        return new Progress(flowId, info.getRunId(), request.migrationNumber(), request.branchId(), info.getStatus(),
                values.get(flow.recordsRead).orElseThrow(), values.get(flow.recordsWritten).orElseThrow(),
                values.get(flow.exportFinished).orElseThrow());
    }

    public Outcome waitForCompletion(String migrationNumber) {
        var result = client.waitForFlow(flowId(migrationNumber));
        if (result.getStatus() == FlowStatus.COMPLETED) {
            return new Outcome(result.getStatus(), result.getSingleOutput(CatalogMigration.Report.class), null);
        }
        return new Outcome(result.getStatus(), null, result.getErrorMessage());
    }

    private static String flowId(String migrationNumber) {
        if (migrationNumber == null || migrationNumber.isBlank()) {
            throw new IllegalArgumentException("A migration number is required");
        }
        return "catalog-migration-" + digest(migrationNumber);
    }

    private static String digest(String value) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(hash);
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA-256 is unavailable", impossible);
        }
    }

    public record Accepted(String flowId, String runId) {}
    public record Progress(String flowId, String runId, String migrationNumber, String branchId, FlowStatus status,
                           int recordsRead, int recordsWritten, boolean exportFinished) {}
    public record Outcome(FlowStatus status, CatalogMigration.Report report, String error) {}
}
