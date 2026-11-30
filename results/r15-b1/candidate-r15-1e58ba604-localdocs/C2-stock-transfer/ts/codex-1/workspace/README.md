# Warehouse transfers

One Dex Flow owns each transfer. The controller starts it with a caller-chosen transfer ID and reads a durable status Attribute. The warehouse service owns stock and ledgers.

The Flow checks source stock before writing anything to the warehouse. Sufficient stock advances through dispatch note, source removal, arrival note, and destination addition, in order. Dex retries the stock read and each mutation for one hour. Exhausting a mutation's retries starts compensation, beginning with the uncertain mutation and then moving backward through the earlier stages. Compensation shares one day of retries. If a reversal call fails, the same pass still tries the earlier reversals. Stable references deduplicate both forward calls and reversals. A transfer stays `in_progress` during compensation and becomes `failed` with the reversal outcome once compensation settles or exhausts its retries.

## Run locally

Use Node.js 22 or 24 and a running Dex Server. Set `DEX_TEST_SERVICES_URL` to the provided warehouse base URL.

```sh
npm ci
npm run check
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

`DEX_SERVER_ADDRESS` and `PORT` default to the values shown. Use the gRPC address of your Dex Server and a free controller port. The controller listens on loopback. Its local SDK cache defaults to `.dex-transfer-cache`, which can be changed with `DEX_BLOB_CACHE_DIR`.

## Controller

Start a transfer with a unique ID that the caller retains for retries and status reads.

```sh
curl -i -X PUT http://127.0.0.1:3000/transfers/transfer-42 \
  -H 'Content-Type: application/json' \
  -d '{"sourceWarehouse":"WH-NORTH","destinationWarehouse":"WH-SOUTH","product":"SKU-1","quantity":5,"note":"Restock"}'

curl -s http://127.0.0.1:3000/transfers/transfer-42
```

- `PUT /transfers/:id` returns HTTP 202 with the transfer ID, Dex run ID, and a `Location` header. Repeating the same parsed request with the same ID returns the same run while Dex retains it. Reusing that ID with different fields returns HTTP 409.
- `GET /transfers/:id` returns the current state. `in_progress` includes the active stage. `refused` includes the available units. `failed` includes the failed stage and whether reversal was completed, unconfirmed, or unnecessary. An unknown or expired transfer returns HTTP 404.
- IDs are 1–64 ASCII letters, digits, underscores, or hyphens and begin with a letter or digit. Source and destination must differ. Quantity must be a positive safe integer. The note is optional.

## Service and timing assumptions

The stock lookup is a snapshot. The warehouse API provides no reservation, so another writer can change the stock between validation and removal. Warehouse processing follows the short durations in [SERVICES.md](SERVICES.md). Compensation gives canceled requests a ten-second settling window. The API has no mechanism to fence writes delayed beyond that window.

Dex measures retry duration from the first attempt it dispatches. An in-flight call can finish after the retry budget, and a queued retry can run late when no Worker is available. An unconfirmed reversal means Dex exhausted the day-long retry budget without confirmation of every reversal. Warehouse reconciliation may still be needed in that case.
