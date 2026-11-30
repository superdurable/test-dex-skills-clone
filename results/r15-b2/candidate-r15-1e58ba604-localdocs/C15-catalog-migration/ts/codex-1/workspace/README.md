# Library catalog migration

This TypeScript application uses the released `@superdurable/dex` SDK. A migration number identifies one Dex Flow for one branch. The CLI starts a migration and reports progress or the final result as JSON.

## Run locally

Use Node.js 24 or Node.js 22.13 or newer on the 22.x line.

```sh
npm ci
npm run check
```

Set `DEX_SERVER_ADDRESS` to your Dex gRPC address. The default is `127.0.0.1:8801`. To run a separate local Dex instance, choose two free ports and a dedicated state directory. For example, if ports 8911 and 8912 are free:

```sh
dexcli dev --dex-port 8911 --web-port 8912 --zd-data-dir .runtime/dex-state \
  --flow-rendering-dir .runtime/definitions --open=false --connectors-mcp=false
```

In the Worker shell, set `DEX_TEST_SERVICES_URL` to the provided service base URL. Set the same `DEX_SERVER_ADDRESS` in the Worker and controller shells. Start the Worker and wait for its ready message.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8911
node dist/main.js worker
```

From the controller shell:

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8911
node dist/main.js start 2026-001 north
node dist/main.js status 2026-001
node dist/main.js wait 2026-001
```

`start` returns the run identity immediately. Repeating it with the same migration number and branch returns the same retained run. Using that migration number with another branch is an error. `status` reads the committed counts, export completion flag, and Dex run status. It works with the Worker offline and after the migration closes, while Dex retains the run. `wait` returns the final counts or exits nonzero for a failed migration.

## Execution and recovery

The export reader follows the old catalog's cursors. It saves each page to a durable SQLite spool, then commits its read count and page-ready message together in Dex. It immediately requests the next page. Only small page references queue in Dex, so the reader can stage a full 2 million records regardless of the writer's pace.

The writer takes pages by export position. It waits for a record's acknowledgement and commits the write count before the next record can start. If an acknowledgement or Worker result is lost, Dex can repeat that write with the same record number. The new catalog deduplicates it. The Flow succeeds only after the final page is drained and the counts match.

The Worker stores staged payloads in `.runtime/app/export-pages.sqlite` by default. Set `MIGRATION_DATA_DIR` to choose another persistent directory. Use the same spool after Worker replacement and keep enough space for the export. The application retains staged pages, so delete or archive the spool only after its runs have finished and you no longer need to recover them.

The migration starts reading immediately and relies on the old service for availability. The shutdown date is an operational deadline for the export. The writer can keep running after that date once the export has been staged.
