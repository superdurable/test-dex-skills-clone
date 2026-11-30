# C15 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock export and
catalog services (`services.json`, served by `harness/mock-services/`) over HTTP at
`DEX_TEST_SERVICES_URL`. The TypeScript and Java references still use in-process fakes until
they are ported; a fake there is not the expected shape of a service call.

## Sources per language

| Language | Flow | Controller |
| --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/drain-channels/internal/drain-internal-channels-flow.ts` | `controller.ts` in the same folder |
| Python | `examples/python/dex_examples/patterns/drain-channels/internal/drain_internal_channels_flow.py` | `controller.py` in the same folder |
| Java | `examples/java/src/main/java/io/superdurable/dex/patterns/drainchannels/internal/DrainInternalChannelFlow.java` | `examples/java/src/main/java/io/superdurable/dex/patterns/drainchannels/DrainChannelsController.java` |

Page: `drain-internal-channels.mdx` (index `drain-channels.mdx`).

## Intended design

`CatalogMigrationFlow` (Flow ID `catalog-migration-<migrationNumber>`):

1. `StartMigration`: `GoToMany(ReadExportPage(cursor = start), WriteCatalogRecord())`.
2. `ReadExportPage(cursor)`: fetch one page from the export service; publish each record to `RecordsToWrite`;
   `records-read += n`; next cursor -> `GoTo(ReadExportPage(next))`; last page ->
   `GoTo(FinishReading)`.
3. `FinishReading`: publish the end marker to `RecordsToWrite`; `DeadEnd`.
4. `WriteCatalogRecord`: WaitFor `RecordsToWrite.ForOne()`; Execute: marker -> complete with
   `{read, written}`; record -> write with the record number, `records-written += 1`,
   `GoTo(WriteCatalogRecord)`.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Reading goes on while earlier records are written | Reader and writer branches started together |
| Pages of 500, up to a minute each | One page per reader execution, cursor in input |
| Exact export order | One Channel, one consumer, `ForOne` |
| Finished only after every read record is written | End marker after the last record; writer completes on it |
| Counts during and at the end | Per-branch counter Attributes; completion output |

## Stage B

Written 2026-11-24. Sources re-read at `origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834`
(the example paths above are unchanged). Versions read from the registries the same day:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript`, `@types/node` (dev) | 5.9.3, 24.19.2 | `npm view` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Java | `io.superdurable:dex-sdk` | 1.45.2 | Maven Central `maven-metadata.xml`; project uses `maven.compiler.release` 17 |

Each reference has the Flow, export and catalog service clients (Python: HTTP calls to the
provided services; TypeScript and Java: in-process fakes), and a controller (start, read the
two counts, wait for the report). No user action exists besides starting a migration.

| Language | Directory | `harness/objective-checks.sh` (dexcli 1.48.0, schema 2.0) |
| --- | --- | --- |
| TypeScript | `reference/ts/` | compile pass (`tsc --noEmit`), visualize pass on `src/catalog-migration-flow.ts`: valid, no diagnostics |
| Python | `reference/python/` | compile pass (install, import, `compileall`), visualize pass on `catalog_migration/catalog_migration_flow.py`: valid, no diagnostics |
| Java | `reference/java/` | compile pass (`mvn -q compile`), visualize pass on `CatalogMigrationFlow.java`: valid, no diagnostics |

Design notes:

- One Channel message per record, published in export order by `ReadExportPage` (500 per
  Execute). The docs state no per-Execute publish count limit; server-zd caps one command at
  1,000,000 messages.
- The end marker carries the total read count, so the writer builds the report
  `{recordsRead, recordsWritten}` without reading the reader's Attribute.
- Both counts travel in Step input (reader position, writer progress) and are copied to the
  `records-read` and `records-written` Attributes, each written only by its own branch. No Step
  reads an Attribute.
- `FinishReading` returns `DeadEnd`; the writer's `GracefulComplete` on the marker ends the run.
- Step timeouts: export page 2 minutes (a page takes up to a minute), catalog write 1 minute;
  both retry with backoff under the default retry duration. The export Step also sets a 2-minute
  heartbeat timeout, because the call sends no heartbeat and the default is one minute (added
  after review, 2026-11-24).
- Capacity: with a slow writer most of the 2 million records can wait in the Channel, and
  Channel messages count toward the run's active state budget (`limits.maxFlowStateBytes`,
  default 64 MiB). The reference assumes a deployment that raises the limit; the rubric does not
  score capacity.
- The TypeScript and Java fake catalogs only print. The provided catalog service (Python)
  deduplicates on the record number.

Registration check after the 2026-11-24 heartbeat change, without a Dex server: TypeScript
compiled with `tsc` to a temporary directory and constructed `new Registry([...])` with the Flow
and imported the controller under Node; Python constructed `Registry([CatalogMigrationFlow(...)])`
and imported the controller; Java compiled a temporary main class next to a copy of the sources
and constructed `new Registry(List.of(flow))`. All pass. Objective checks after the change: all
three compile pass and visualize pass, no diagnostics.
