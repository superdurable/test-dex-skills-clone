package example.catalogmigration;

import example.catalogmigration.CatalogMigrationFlow.CatalogMigration;
import example.catalogmigration.CatalogMigrationFlow.MigrationReport;
import example.catalogmigration.CatalogServices.FakeNewCatalog;
import example.catalogmigration.CatalogServices.FakeOldCatalogExport;
import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;

import java.util.List;

/** A minimal controller: start a migration, read its counts, and wait for its report. */
public class CatalogMigrationController {
    private final Client client;
    private final CatalogMigrationFlow flow;

    public CatalogMigrationController(final Client client, final CatalogMigrationFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    /** How many records have been read and written so far. */
    public static final class MigrationProgress {
        public final long recordsRead;
        public final long recordsWritten;

        public MigrationProgress(final long recordsRead, final long recordsWritten) {
            this.recordsRead = recordsRead;
            this.recordsWritten = recordsWritten;
        }
    }

    public static String migrationFlowId(final String migrationNumber) {
        return "catalog-migration-" + migrationNumber;
    }

    /** Starts one run per migration number; starting it again starts nothing new. */
    public String startMigration(final CatalogMigration migration) {
        final String flowId = migrationFlowId(migration.migrationNumber);
        try {
            client.startFlow(flow, flowId, migration);
        } catch (final FlowAlreadyStartedException alreadyStarted) {
            // The migration already runs under this ID.
        }
        return flowId;
    }

    /** Reads how many records have been read and written so far. */
    public MigrationProgress readProgress(final String migrationNumber) {
        final AttributeValues values = client.getAttributes(
                migrationFlowId(migrationNumber),
                CatalogMigrationFlow.RECORDS_READ,
                CatalogMigrationFlow.RECORDS_WRITTEN);
        return new MigrationProgress(
                values.get(CatalogMigrationFlow.RECORDS_READ).orElse(0L),
                values.get(CatalogMigrationFlow.RECORDS_WRITTEN).orElse(0L));
    }

    /** Waits for the migration to finish and returns its report. */
    public MigrationReport waitForReport(final String migrationNumber) {
        return client.waitForFlow(migrationFlowId(migrationNumber)).getSingleOutput(MigrationReport.class);
    }

    public static CatalogMigrationController create(final String serverAddress) {
        final CatalogMigrationFlow flow =
                new CatalogMigrationFlow(new FakeOldCatalogExport(1_234), new FakeNewCatalog());
        final BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-blob-cache/catalog-migration", 1L << 28));
        final Client client = new Client(
                new Registry(List.of(flow)),
                cache,
                ClientOptions.newBuilder().serverAddress(serverAddress).build());
        return new CatalogMigrationController(client, flow);
    }
}
