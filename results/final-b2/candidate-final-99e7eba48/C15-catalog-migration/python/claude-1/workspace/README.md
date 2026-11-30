# Catalog migration (Dex, Python)

- `catalog_migration/migration_flow.py` – the `CatalogMigrationFlow` (one Flow per migration, ID `catalog-migration-<number>`).
- `catalog_migration/services.py` – fixed-result stand-ins for the old export and the new catalog.
- `catalog_migration/controller.py` – starts the migration, reads progress, waits for the report.

Run: `pip install -r requirements.txt`, `dexcli dev`, then
`python -m catalog_migration.controller --server <dex server address> --migration 1 --branch central`.
Check the graph: `dexcli visualize catalog_migration/migration_flow.py --schema-version 2.0 --json --out fdg/catalog-migration`.
