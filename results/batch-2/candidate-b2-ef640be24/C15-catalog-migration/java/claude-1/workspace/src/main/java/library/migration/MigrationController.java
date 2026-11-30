package library.migration;

import io.superdurable.dex.*;
import java.time.Duration;

/** Minimal boundary: start a migration, read progress, wait for the report. */
public class MigrationController {
    private final Client client;
    private final CatalogMigrationFlow flow;

    public MigrationController(Client client, CatalogMigrationFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public static String flowId(long migrationNumber) {
        return "catalog-migration-" + migrationNumber;
    }

    /** Librarian action: start. Repeating the call for the same migration number is harmless. */
    public String startMigration(long migrationNumber, String branchId) {
        return client.startFlow(flow, flowId(migrationNumber), new MigrationRequest(migrationNumber, branchId),
                StartFlowOptions.newBuilder()
                        .requestId("start-" + migrationNumber)
                        .ignoreAlreadyStarted(true)
                        .build());
    }

    /** Librarian view: records read and written so far. */
    public Progress getProgress(long migrationNumber) {
        AttributeValues values = client.getAttributes(flowId(migrationNumber), flow.recordsRead, flow.recordsWritten);
        return new Progress(values.get(flow.recordsRead).orElse(0L), values.get(flow.recordsWritten).orElse(0L));
    }

    /** Blocks until the migration ends; returns the report of records read and written. */
    public MigrationReport waitForReport(long migrationNumber, Duration timeout) {
        FlowResult result = client.waitForFlow(flowId(migrationNumber), timeout);
        if (result.getStatus() != FlowStatus.COMPLETED) {
            throw new IllegalStateException("migration ended " + result.getStatus());
        }
        return result.getSingleOutput(MigrationReport.class);
    }
}
