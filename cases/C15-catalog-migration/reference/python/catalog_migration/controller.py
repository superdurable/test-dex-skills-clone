"""A minimal controller: start a migration, read its counts, and wait for its report."""

from __future__ import annotations

import os
from dataclasses import dataclass

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowAlreadyStartedError,
    Registry,
    open_blob_cache,
)

from catalog_migration.catalog_migration_flow import (
    RECORDS_READ,
    RECORDS_WRITTEN,
    CatalogMigration,
    CatalogMigrationFlow,
    MigrationReport,
)
from catalog_migration.catalog_services import NewCatalog, OldCatalogExport


@dataclass(frozen=True)
class MigrationProgress:
    records_read: int
    records_written: int


def migration_flow_id(migration_number: str) -> str:
    return f"catalog-migration-{migration_number}"


class CatalogMigrationController:
    def __init__(self, client: Client, flow: CatalogMigrationFlow) -> None:
        self.client = client
        self.flow = flow

    def start_migration(self, migration: CatalogMigration) -> str:
        """Starts one run per migration number; starting it again starts nothing new."""
        flow_id = migration_flow_id(migration.migration_number)
        try:
            self.client.start_flow(self.flow, flow_id, migration)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    def read_progress(self, migration_number: str) -> MigrationProgress:
        """Reads how many records have been read and written so far."""
        values = self.client.get_attributes(
            migration_flow_id(migration_number), RECORDS_READ, RECORDS_WRITTEN
        )
        return MigrationProgress(
            records_read=values.get(RECORDS_READ) or 0,
            records_written=values.get(RECORDS_WRITTEN) or 0,
        )

    def wait_for_report(self, migration_number: str) -> MigrationReport:
        """Waits for the migration to finish and returns its report."""
        result = self.client.wait_for_flow(migration_flow_id(migration_number))
        return result.single_output(MigrationReport)


def new_catalog_migration_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> CatalogMigrationController:
    flow = CatalogMigrationFlow(OldCatalogExport(), NewCatalog())
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/catalog-migration", max_bytes=1 << 28)
    )
    client = Client(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return CatalogMigrationController(client, flow)
