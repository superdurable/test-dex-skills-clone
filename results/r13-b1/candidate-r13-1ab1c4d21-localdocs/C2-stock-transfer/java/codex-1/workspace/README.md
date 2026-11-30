# Warehouse transfers

One Dex Flow owns each transfer. The controller accepts a transfer ID and request, then reads the transfer's durable state by ID. Submitting a transfer is the only user action. The worker checks source stock, then writes the dispatch note, removes stock, writes the arrival note, and adds stock. Each successful step commits the next stage with its transition.

Each forward stage has its own one-hour retry budget. A failed stock check ends the transfer without warehouse mutations. Insufficient stock ends it as refused. A failed mutation sends the transfer to reversal. Reversal starts with the failed stage because a timeout can hide an applied change, then visits earlier stages in reverse order. All reversal attempts share a one-day retry budget. The transfer stays in progress during rollback and becomes failed when rollback finishes or its budget runs out. The state records whether rollback was confirmed.

Forward calls and reversals each have a stable reference derived from the transfer ID and stage. The warehouse service owns deduplication, stock and ledgers. Dex owns transfer progress.

## Run locally

Requires Java 21+, Maven, a Dex server, and the provided warehouse service. The project uses the released `io.superdurable:dex-sdk:1.45.2` package from Maven Central.

```sh
mkdir -p .run/tmp
mvn -Dmaven.repo.local="$PWD/.run/m2" package dependency:copy-dependencies
```

If you need a local Dex server, start one with unused ports and its own state directory. The port numbers below are examples.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.run/dex-state" \
  --server-log-folder "$PWD/.run/dex-logs" --open=false --connectors-mcp=false &
echo $! > .run/dex-dev.pid
```

Start the controller and its Dex Worker with the warehouse URL already set in `DEX_TEST_SERVICES_URL`.

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 TRANSFER_HTTP_PORT=8080 \
  java --enable-native-access=ALL-UNNAMED -Djava.io.tmpdir="$PWD/.run/tmp" \
  -cp 'target/classes:target/dependency/*' warehouse.Main &
echo $! > .run/controller.pid
```

The API binds to loopback. It starts accepting requests after the Worker registers. Set `TRANSFER_CACHE_DIR` for each instance that needs its own blob cache. Stop only the recorded PIDs of instances you started.

## Controller

Pick a unique transfer ID of up to 80 letters, digits, underscores or hyphens, starting with a letter or digit.

```sh
curl -i -X POST http://127.0.0.1:8080/transfers/transfer-001 \
  -H 'Content-Type: application/json' \
  -d '{"sourceWarehouse":"WH-NORTH","destinationWarehouse":"WH-SOUTH","product":"SKU-1","quantity":3,"note":"Rebalance"}'

curl -s http://127.0.0.1:8080/transfers/transfer-001
```

POST returns `202 Accepted` with a `Location` header. Repeat with the same ID and request body if acceptance is uncertain. A different request under the same ID returns `409 Conflict`. GET returns the committed request, status, current stage, and any failure reason. If the warehouse still has unconfirmed reversals at the deadline, GET reports `FAILED` with `reversal: "UNCONFIRMED"`.

## Assumptions

- Transfer IDs are globally unique for the warehouse integration and are never reused, including after Dex purges old history. A transfer moves a positive integer quantity between distinct warehouses.
- The source stock read is a preflight check. The provided API exposes independent stock reads and writes, so its contract would need a reservation or atomic conditional removal to guarantee stock availability across concurrent writers.
- The warehouse applies a timed-out change before reporting that timeout, as documented. If the service can instead apply a first request after its reversal returns, it needs to fence the original reference for rollback to cover that case.
- Retry budgets start at the first Dex attempt for each forward stage and at the first reversal attempt for rollback. The application's request timeouts respect the remaining budget. Integration runs can use shorter budgets through `TRANSFER_TEST_FORWARD_SECONDS` and `TRANSFER_TEST_REVERSAL_SECONDS`.
