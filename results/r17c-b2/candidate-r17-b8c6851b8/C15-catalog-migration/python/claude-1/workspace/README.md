# Catalog migration (Dex, Python)

Install: `pip install .` (deps: dex-python-sdk, httpx). Needs a Dex server (`dexcli dev`) and `DEX_TEST_SERVICES_URL`.

    export DEX_SERVER_ADDRESS=127.0.0.1:8801
    python -m catalog_migration.app worker            # runs the Worker
    python -m catalog_migration.app start 1 north     # migration number, branch (Flow ID catalog-migration-<n>)
    python -m catalog_migration.app status 1          # records read / written
    python -m catalog_migration.app wait 1            # blocks; prints final read/written counts

Design: one Flow per migration. ReadPages reads page after page (no waiting on the writer) and publishes
each to a Channel; ReceivePage/WriteChunk write records one per call, strictly in order, in a single
sequential chain. Read-ahead is capped at 50 pages (back pressure via an ack Channel) to bound Flow state.
Progress: `records-read` per page, `records-written` per 50 records. Completion happens only when the
last page is fully written; output = read and written counts.

Assumptions: a failed fetch/write is retried by Dex (writes are idempotent by record_number); progress
for written is committed every 50 records; starting an already-used migration number is rejected.
