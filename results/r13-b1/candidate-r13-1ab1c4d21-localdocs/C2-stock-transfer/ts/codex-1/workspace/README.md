# Warehouse transfers

Each transfer is one Dex Flow. Starting a transfer is the only staff action that changes state. Dex stores the request and current transfer status, and the warehouse service owns stock and ledger entries.

The Flow checks the source stock, then writes the dispatch note, removes stock, writes the arrival note, and adds stock. Each stage is a separate durable Step with its own one-hour retry budget. Insufficient stock ends the Flow as refused before any warehouse write. If a stage exhausts retries, rollback starts with that stage and works backward, using the same references across retries. Rollback has a shared one-day retry budget. After rollback, staff can see whether it finished or requires reconciliation.

## Run

Use Node.js 22 or 24 and a running Dex Server. Set `DEX_TEST_SERVICES_URL` to the provided warehouse base URL and `DEX_SERVER_ADDRESS` to the Dex gRPC address. The application starts the Dex Worker and the loopback HTTP controller in one process.

```sh
npm ci
npm run build
export DEX_SERVER_ADDRESS=127.0.0.1:8801
node dist/main.js &
controller_pid=$!
printf 'Controller PID %s\n' "$controller_pid"
```

Use the URL printed at startup. Set `PORT` to a free port if you want a fixed address. Dex payloads are cached under `.local/blob-cache` by default. To stop this controller, send `kill -TERM "$controller_pid"` from the shell that launched it.

For a separate local Dex instance, choose two free ports and its own state directory, as in this example. Start the app with the resulting gRPC address.

```sh
dexcli dev --dex-port 39541 --web-port 39542 --zd-data-dir "$PWD/.local/dex-dev" --connectors-mcp=false --open=false &
dex_pid=$!
printf 'Dex dev PID %s\n' "$dex_pid"
export DEX_SERVER_ADDRESS=127.0.0.1:39541
```

To stop that local instance, use `kill -INT "$dex_pid"` from the shell that launched it.

## Controller

Set `CONTROLLER_URL` to the printed loopback URL.

```sh
curl -fsS "$CONTROLLER_URL/transfers" -H 'Content-Type: application/json' -d '{
  "transferId": "transfer-001",
  "sourceWarehouse": "WH-NORTH",
  "destinationWarehouse": "WH-SOUTH",
  "product": "SKU-1",
  "quantity": 12,
  "note": "Weekly replenishment"
}'

curl -fsS "$CONTROLLER_URL/transfers/transfer-001"
```

`POST /transfers` returns HTTP 202 with the transfer ID and a `Location` header. The note is optional. Use a caller-chosen `transferId` so you can safely resend the same request after losing a response. The controller generates a UUID when the ID is omitted. An existing ID with a different request returns HTTP 409.

`GET /transfers/{transferId}` returns the request and its current status. `in_progress` includes the current stage, including rollback. `refused` includes the available source units. `failed` includes the failed stage and the rollback outcome. An incomplete rollback also includes original warehouse operation references that may need reconciliation. Terminal status is available for as long as Dex retains the run.

## Assumptions

- Warehouses must differ and quantities must be positive whole units. Availability is checked against the source stock snapshot. The warehouse API provides no atomic check-and-reserve operation, so other writers can change stock between the check and removal.
- An unavailable stock check gets the same one-hour retry budget as a transfer stage. If the check exhausts retries, the transfer fails before any warehouse write.
- Rollback has one shared one-day budget. The controller reports the transfer as in progress while rollback is retrying, then failed with the recorded rollback outcome.
- Each warehouse write and reversal uses a separate stable reference. An HTTP 504 can mean the service already applied the operation. Requests are bounded at ten seconds, above the documented service duration. The service contract governs the order in which it applies a request and returns a timeout.
- The controller is intended for trusted local callers. Staff have one write action, starting a transfer.

Run `npm run check` to type-check and `npm run graph` to validate the Flow definition graph with `dexcli`.
