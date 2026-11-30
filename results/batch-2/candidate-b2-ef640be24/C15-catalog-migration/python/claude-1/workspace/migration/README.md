# Catalog migration (Dex, Python)
- `flow.py` – `CatalogMigrationFlow` (one Flow per migration, ID `catalog-migration-<n>`).
- `external.py` – fixed-result stand-ins for the old export and new catalog.
- `controller.py` – starts a migration, reads progress, waits for the report.

Run: `uv venv && uv pip install dex-python-sdk`, `dexcli dev`, then
`PYTHONPATH=migration .venv/bin/python migration/controller.py <server-address> 1 Main`
