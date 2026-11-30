# Warehouse transfers

A Dex Flow owns each transfer. It checks source stock, writes the dispatch note,
removes source units, writes the arrival note, and adds destination units. Each
warehouse stage has its own durable retry budget. A failed write leads to
reversal of the attempted stages, newest first, within a shared one-day retry
budget. The failed stage is included because it may have applied its write.
Dex stores the transfer request and the staff-visible status. The warehouse
service owns stock, ledger entries, and operation deduplication.

The controller exposes start and status over HTTP.

## Run

Use Node.js 22 or 24 and a compatible Dex Server. On a local Dex setup, use
the gRPC address printed by `dexcli dev`. The controller listens on loopback
and runs the Dex Worker in the same process.

```bash
npm ci
npm run build
export DEX_SERVER_ADDRESS=127.0.0.1:8801
# DEX_TEST_SERVICES_URL must be set to the supplied warehouse service URL.
npm start
```

Set `PORT` to change the controller's default port of 3000. Set it to `0`
to have the OS choose a free port, which the controller prints at startup.

## Controller

Send a JSON request to start the Flow. The start returns HTTP 202 with
`transferId` and `runId` when Dex accepts it. Save the ID before submitting.
Replaying the same ID and transfer details attaches to the same run. Using
the ID with different details returns HTTP 409.

```bash
curl -sS -X POST http://127.0.0.1:3000/transfers \
  -H 'Content-Type: application/json' \
  -d '{
    "transferId": "transfer-0001",
    "sourceWarehouse": "WH-NORTH",
    "destinationWarehouse": "WH-SOUTH",
    "product": "SKU-1",
    "quantity": 12,
    "note": "Restock"
  }'

curl -sS http://127.0.0.1:3000/transfers/transfer-0001
```

The status read returns the request and one of `in_progress`, `completed`,
`refused`, or `failed`. During reversal, the status is `in_progress`
with stage `reversing`. A failed transfer reports the failed stage and
whether reversal was `completed`, `incomplete`, or `unneeded`. An
incomplete reversal means one or more reversals could not be confirmed
within the retry window.

## Assumptions

- A transfer moves a positive whole number of units between distinct
  warehouses. Callers supply a unique transfer ID for each new transfer.
- The stock check uses the warehouse's reported balance at the time of the
  check. The warehouse API exposes the check and removal as separate
  operations and provides no stock reservation.
- Deduplication and rollback depend on the warehouse honoring references
  as documented. The service processes requests within the documented
  time bounds and reports a timeout-after-apply after applying the write.
- Each stage and the shared reversal phase have a deadline stored in Dex.
  Dex resumes pending work when a Worker is available. Staff can still
  read the last committed status from Dex while a Worker is unavailable.
