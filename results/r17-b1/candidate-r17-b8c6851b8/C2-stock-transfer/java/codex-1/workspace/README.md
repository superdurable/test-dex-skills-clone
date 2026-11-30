# Warehouse transfers

Each transfer ID identifies one Dex Flow. Its input names the source warehouse, destination warehouse, product, quantity, and optional note. The start command returns once Dex accepts the request. The status command reads the committed transfer state directly from Dex.

The Flow checks source stock before any write. Four separate Steps commit the dispatch note, source removal, arrival note, and destination addition in order. Dex retries each warehouse Step for one hour. An exhausted stock check fails without writes. An exhausted mutation starts a reversal of that mutation and all preceding mutations. This includes an operation whose response was lost after it was applied.

Reversal walks the attempted mutations in reverse order, using a single one-day Dex retry budget. Each attempt continues to earlier operations if an individual reversal is unavailable. Each forward or reverse operation uses its own deterministic reference derived from the transfer ID. The transfer stays in progress during reversal, then becomes failed. Status shows whether all reversals were confirmed or the reversal budget was exhausted.

## Assumptions

- A positive integer quantity and two different warehouse IDs are required. Use a new UUID for each logical transfer and reuse it with the same arguments to retry submission.
- The warehouse stock read is a point-in-time check. The service contract has no atomic check-and-reserve operation, so independent stock writers can change stock between the check and removal.
- The service settles a warehouse request within its documented duration. Its timeout-after-apply response means the warehouse change has already happened.

## Build and run

Install JDK 17 or newer and Maven. Set `DEX_TEST_SERVICES_URL` to the provided warehouse service URL and `DEX_SERVER_ADDRESS` to your Dex gRPC address. The latter defaults to `127.0.0.1:8801`. Use `DEX_CACHE_DIR` to override the default local cache directory, `.dex-cache`.

```sh
mvn package

# In a dedicated terminal, start the worker and wait for registration.
java -jar target/warehouse-transfer.jar worker

# In another terminal, submit and read a transfer.
transfer_id="$(uuidgen | tr '[:upper:]' '[:lower:]')"
java -jar target/warehouse-transfer.jar start "$transfer_id" WH-NORTH WH-SOUTH SKU-1 3 "Restock"
java -jar target/warehouse-transfer.jar status "$transfer_id"
```

In a sandbox that restricts access to the OS temporary directory, create a writable directory such as `.work/java-tmp` and pass `-Djava.io.tmpdir="$PWD/.work/java-tmp"` before `-jar`.

`start` returns the transfer ID and Dex run ID as JSON. Repeating the same submission returns the original run ID. A reused transfer ID with different input is rejected. `status` returns JSON with `IN_PROGRESS`, `COMPLETED`, `REFUSED`, or `FAILED`, plus the current or terminal stage and reversal state. Reads work without a running Worker while Dex retains the run.

To validate the Flow graph locally, run:

```sh
dexcli visualize src/main/java/warehouse/TransferFlow.java --json --out target/TransferFlow
```
