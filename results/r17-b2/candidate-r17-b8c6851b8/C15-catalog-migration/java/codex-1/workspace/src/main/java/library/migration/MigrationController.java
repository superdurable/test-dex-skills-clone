package library.migration;

import io.superdurable.dex.Client;
import io.superdurable.dex.FlowResult;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.LongPollTimeoutException;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;

public final class MigrationController {
    private final Client client;
    private final CatalogMigration flow;

    public MigrationController(Client client, CatalogMigration flow) {
        this.client = client;
        this.flow = flow;
    }

    public Started start(String migrationNumber, String branchId) {
        String flowId = flowId(migrationNumber);
        if (branchId == null || branchId.isBlank() || branchId.length() > 200
                || branchId.equals(".") || branchId.equals("..")
                || branchId.codePoints().anyMatch(Character::isISOControl)) {
            throw new IllegalArgumentException("Enter a valid branch identifier of up to 200 characters");
        }
        var request = new CatalogMigration.Request(migrationNumber, branchId);
        var options = StartFlowOptions.newBuilder()
                .requestId("start-" + branchHash(branchId))
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.request, request)
                .build();
        try {
            String runId = client.startFlow(flow, flowId, request, options);
            return new Started(flowId, runId, migrationNumber, branchId);
        } catch (FlowAlreadyStartedException conflict) {
            throw new IllegalArgumentException("Migration number " + migrationNumber + " is already in use", conflict);
        }
    }

    public Progress status(String migrationNumber) {
        String flowId = flowId(migrationNumber);
        var info = client.describeFlow(flowId);
        var values = client.getAttributes(flowId, flow.request, flow.recordsRead, flow.recordsWritten,
                flow.exportStatus, flow.exportError);
        var request = values.get(flow.request).orElseThrow();
        return new Progress(info.getRunId(), request.migrationNumber(), request.branchId(), info.getStatus(),
                values.get(flow.exportStatus).orElse(CatalogMigration.ExportStatus.READING),
                values.get(flow.recordsRead).orElse(0), values.get(flow.recordsWritten).orElse(0),
                values.get(flow.exportError).orElse(null));
    }

    public Outcome await(String migrationNumber, Duration timeout) {
        String id = flowId(migrationNumber);
        FlowResult result;
        try {
            result = client.waitForFlow(id, timeout);
        } catch (LongPollTimeoutException pending) {
            Progress progress = status(migrationNumber);
            if (progress.status() == FlowStatus.RUNNING) {
                return new Outcome(progress, null, null);
            }
            result = client.waitForFlow(id, Duration.ofSeconds(5));
        }
        CatalogMigration.Result counts = result.getStatus() == FlowStatus.COMPLETED
                ? result.getSingleOutput(CatalogMigration.Result.class) : null;
        return new Outcome(status(migrationNumber), counts, result.getErrorMessage());
    }

    private static String flowId(String migrationNumber) {
        if (migrationNumber == null || !migrationNumber.matches("[A-Za-z0-9][A-Za-z0-9_.-]{0,99}")) {
            throw new IllegalArgumentException("Enter a migration number of up to 100 letters, digits, or ._- characters");
        }
        return "catalog-migration-" + migrationNumber;
    }

    private static String branchHash(String branchId) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(branchId.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    public record Started(String flowId, String runId, String migrationNumber, String branchId) {}
    public record Progress(String runId, String migrationNumber, String branchId, FlowStatus status,
                           CatalogMigration.ExportStatus exportStatus, int recordsRead, int recordsWritten,
                           String exportError) {}
    public record Outcome(Progress progress, CatalogMigration.Result result, String error) {}
}
