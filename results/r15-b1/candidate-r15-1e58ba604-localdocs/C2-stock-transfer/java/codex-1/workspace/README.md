# Warehouse transfers

Each transfer is one Dex Flow. The initial state is committed with admission. The
Flow checks source stock, then records dispatch, removes stock, records arrival,
and adds stock in four ordered Steps. An insufficient balance closes the Flow as
`refused` with no mutation. The read-only stock check also has a one-hour retry
budget. Exhausting it fails the transfer without reversal.

Each mutation has its own one-hour Dex Execute retry budget. When it runs out,
the Flow reverses the attempted mutation and all earlier mutations, newest
first. The same transfer ID and stage determine the original and reversal
references on every attempt. Rollback uses a single one-day Dex retry budget and
tries every eligible operation per attempt, so a persistently unavailable
reversal does not prevent the other reversals from being attempted. The status
remains `in_progress` during rollback, then becomes `failed` with a reversal
result of `confirmed` or `unconfirmed`. The latter indicates that one or more
reversals may still require warehouse reconciliation.

The stock check is a point-in-time read. The warehouse API has no reservation
or conditional removal, so the availability check assumes that competing
writers do not consume that balance between the check and removal. Rollback
waits briefly before starting to let in-flight requests settle within the
warehouse service's documented response time.

## Run

Use JDK 17 or later and Maven. The build uses the released
`io.superdurable:dex-sdk:1.45.2` package.

```sh
mvn package dependency:copy-dependencies -DincludeScope=runtime
```

Set `DEX_SERVER_ADDRESS` to the Dex gRPC address and
`DEX_TEST_SERVICES_URL` to the supplied warehouse base URL. The controller
binds to loopback on `TRANSFER_PORT` (default `8080`). The Dex address defaults
to `127.0.0.1:8801` and the SDK blob cache defaults to `.dex/cache`. Start the
worker and controller together.

```sh
java --enable-native-access=ALL-UNNAMED -cp 'target/classes:target/dependency/*' warehouse.Main
```

If you need a separate local Dex server, choose unused ports and a new state
directory. Run this command in its own terminal, then use
`DEX_SERVER_ADDRESS=127.0.0.1:18801` for the application. The example assumes
ports `18801` and `18802` are free.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.dex/local-state" \
  --server-log-folder "$PWD/.dex/local-logs" --connector-config-dir "$PWD/.dex/connectors" \
  --connectors-mcp=false --open=false
```

## Start and read a transfer

Generate a UUID for each new transfer. Retrying the same PUT with that UUID and
the same input returns the existing run while Dex retains it. A different
payload under the same retained UUID returns HTTP 409. Use a fresh UUID for a
new transfer. Omit `note` when there is no note.

```sh
transfer_id=$(uuidgen)
url="http://127.0.0.1:${TRANSFER_PORT:-8080}/transfers/$transfer_id"

curl --fail-with-body -X PUT "$url" -H 'Content-Type: application/json' -d '
{
  "sourceWarehouse": "WH-NORTH",
  "destinationWarehouse": "WH-SOUTH",
  "product": "SKU-1",
  "quantity": 3,
  "note": "Rebalance stock"
}'

curl --fail-with-body "$url"
```

PUT returns HTTP 202 with the transfer ID and Dex run ID. GET returns the input,
current status, active or failed stage, and reversal result when applicable.
The status is one of `in_progress`, `completed`, `refused`, or `failed`.
GET also works after the Flow closes for as long as the Dex server retains the
run. The default closed-run retention for `dexcli dev` is seven days.

To validate the Flow graph with the Dex CLI, run the following after the build.

```sh
dexcli visualize src/main/java/warehouse/TransferFlow.java --json \
  --lint app --out target/TransferFlow
jq -e '.valid == true' target/TransferFlow.json
```
