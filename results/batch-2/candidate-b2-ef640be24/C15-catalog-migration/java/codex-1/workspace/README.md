# Library catalog migration

Java 17+, Maven, `io.superdurable:dex-sdk:1.45.2`, and `dexcli` are required. The example uses a fixed two-page export (three records) and a fixed successful catalog write; neither contacts an external catalog. The only requested actions are start and read state, exposed by `MigrationController`. `Main` is a minimal command-line caller and worker.

```sh
mvn compile
mkdir -p definitions
dexcli visualize src/main/java/library/CatalogMigration.java --schema-version 2.0 --json --out definitions/catalog
dexcli dev --flow-rendering-dir definitions
# In another terminal; leave this process running until completion.
mvn exec:java -Dexec.mainClass=library.Main -Dexec.args='start M-123 central'
# From another terminal, including while the migration runs:
mvn exec:java -Dexec.mainClass=library.Main -Dexec.args='state M-123'
```

Set `DEX_ADDRESS` if the dev server chose another address. `start` prints the Flow ID, waits for completion, and prints the final result; `state` reads the retained attributes. The controller itself returns immediately on accepted start. A different branch with the same migration number is a conflicting start. Retrying the identical request uses the same request ID and disallows reuse of the migration number after completion. A transport error may leave start acceptance unknown: retry the same request, not a new migration number.

## Process design

One migration number identifies one Flow and one branch. Start initializes counters and fans out a page reader and a single writer. The reader fetches one page per Step and atomically queues it with the updated read count; it immediately schedules the next fetch. The FIFO Channel preserves pages while the writer writes each record in page order. Each write is one Step and commits its count before scheduling the next write. The last page is a durable end marker. Only after its last record is written does the writer set completed and return the read and written totals; graceful completion also waits for the reader branch. An empty final page is supported. There are no user decisions or other actions.

The queue can grow to the entire export if reading outpaces writing; allow storage for up to two million records plus Dex execution history. Each record incurs an individual Step and its page is carried in the Step input; benchmark storage and throughput for the real record size before a large migration. Counters represent committed progress, so an in-flight successful provider call can precede the visible written count until its Step commits. The original catalog adapter must return a stable, repeatable ordered export for the same branch and page on retry and identify the last page correctly. It must enforce a call timeout no greater than the two-minute Step timeout; the Step heartbeat timeout accommodates a one-minute fetch. The new catalog adapter must enforce its own timeout below 30 seconds and use the record number as its idempotency reference. If a write succeeds but its Step result is lost, Dex retries that same record before proceeding; the catalog's duplicate suppression is required for correctness. The example assumes record numbers uniquely identify records within the target's deduplication scope. Both adapters should throw on transient failure so Dex retries; exhausted retries fail the Flow rather than claiming completion. Real credentials, service implementations, operational recovery, retention, and capacity configuration are outside this stub example.

The source has no UI, connector credentials, timers, RPC actions, or SubFlows. Attributes own branch, status, and counts; the Channel owns pending pages. Only the reader changes the read count, and only the writer changes the written count, so they do not contend on shared counters. No AttributeMap loads or locks are needed. Flow and Step names and serialized input fields are durable identifiers and must remain compatible with open runs.
