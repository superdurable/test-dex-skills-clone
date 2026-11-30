# Regional budget revisions

Each Dex run represents one revision round for the shared regional spreadsheet. A single Flow ID admits one active round. The start input contains one adjustment per department. The Flow fans out approval Steps, which independently publish their results to a durable queue as they finish.

One consumer takes those results. For an approval that passed, it records the application start and moves through open draft, compute, and save Steps before it takes another result. Each service Step has two attempts and its own timeout. Failure recovery sends the department to the report and lets the consumer continue. An obsolete compute goes straight to the report as withdrawn. The spreadsheet is authoritative for the balance. Dex stores progress and the final report, which lists departments in input order.

## Run the worker and controller

Use Go 1.24 or newer and a compatible Dex server. The application was verified
with dexcli v1.48.1 and server-zd v0.1.37. The released Go SDK and its
dependencies are pinned in `go.mod` and `go.sum`.

```sh
go build -o budgetctl ./cmd/budgetctl
export DEX_ADDRESS=127.0.0.1:8801
# Set DEX_TEST_SERVICES_URL to the provided services' base URL.
./budgetctl worker
```

Keep the worker running. In another shell with the same `DEX_ADDRESS`, save a
round input such as the following as `round.json`.

```json
{
  "label": "2026-Q4",
  "adjustments": [
    {"department": "Marketing", "amount_usd": 1200.50},
    {"department": "Operations", "amount_usd": -300}
  ]
}
```

```sh
run_id=$(./budgetctl start round.json)
./budgetctl status "$run_id"
./budgetctl report "$run_id"
```

`start` prints the run ID. Finance submits one round per quarter and uses the
same label and input when retrying the latest start. Dex returns that run ID on
replay, even after completion. A different round can start once the active one
closes. `status` shows committed progress as JSON. `report` waits for completion
and prints the final table in UTC. Both commands use the latest run if no run ID
is supplied. Keep the run ID for later reads while Dex retains it, or redirect
`report` to a file for longer retention.

## Operational assumptions

- An approval response other than `passed` is a business rejection. The report
  marks it failed at approval, with empty application times because no draft was
  opened. Approval transport or service errors get two attempts.
- One round supports up to 999 departments under Dex's default active Step
  limit. Provide at least one Step slot per department plus one for the
  spreadsheet path so long checks can all run concurrently. A worker reserves
  one additional slot for RPCs. If the server caps slots per worker below the
  required capacity, run additional workers against the same Dex server.
- The supplied API says its documented failures and obsolete results leave the
  saved sheet unchanged. It provides no draft cancellation, idempotency, or
  status lookup. If a worker or connection dies after a provider mutation but
  before Dex records its result, the application may repeat that call and cannot
  determine from the supplied API whether the original mutation took effect.

## Verify source

```sh
make check
```
