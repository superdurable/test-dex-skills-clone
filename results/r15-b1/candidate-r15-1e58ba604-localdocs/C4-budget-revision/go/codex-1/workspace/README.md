# Regional budget revisions

One Dex Flow represents one quarter's revision round. It fans out an approval
Step for every department. Passed approvals enqueue adjustments immediately.
One durable spreadsheet consumer runs the open, compute, and save Steps in
sequence, then resumes consuming the queue. Approval failures bypass the
spreadsheet. A report Step waits for one terminal result per department and
commits the report in input order.

Every service Step has two attempts. An exhausted spreadsheet Step records
its department's failure and returns the consumer to the queue. An obsolete
compute records a withdrawal through the same path.

The controller exposes one finance action, starting a round, and commands to
read progress or the final report. Each quarter is a distinct retained Dex
Flow. Start the next quarter after the previous round ends since they share
the same sheet. Only a passed approval enters the spreadsheet sequence.
Application timestamps are UTC and are null for adjustments that never
entered that sequence. The completion timestamp records the terminal
decision even for an approval failure. A failed or obsolete draft is
abandoned because the service exposes no discard operation.

## Run

Build with Go 1.26.5 and point the controller and worker at your Dex
FlowService. The default is `127.0.0.1:8801`. Set `DEX_SERVER_ADDRESS` or put
`-server host:port` before the command to override it.

```sh
go build -o budgetctl ./cmd/budget
./budgetctl worker
```

The worker reads `DEX_TEST_SERVICES_URL` on startup and connects to the
approval and spreadsheet services described in [SERVICES.md](SERVICES.md).
In another terminal, submit one adjustment per department.

```sh
./budgetctl start - <<'JSON'
{
  "quarter": "2026-Q4",
  "adjustments": [
    {"department": "Marketing", "amount_usd": 12500.00},
    {"department": "Operations", "amount_usd": -4000.00}
  ]
}
JSON
./budgetctl status 2026-Q4
./budgetctl wait 2026-Q4
./budgetctl report 2026-Q4
```

`start` also accepts a JSON file path. Resubmitting the same input returns the
existing run ID. A different submission for the same quarter is rejected.
`status` shows each department's current Step or terminal outcome. `wait`
blocks until completion and prints the report. `report` reads an already
published report, including after the worker stops.

One round supports up to 998 departments under the default Dex active-Step
limit. Provide enough worker slots for all approval calls to run concurrently
and for the spreadsheet consumer to make progress during approval checks.
The default worker grows up to 256 slots under the default server cap.
Run multiple workers for larger rounds or raise the server cap and set
`-slots` accordingly.

The retry guarantee covers the documented service outcomes, including
HTTP 503 responses that make no changes. The spreadsheet API does not expose
idempotency keys or a way to look up ambiguous writes. If a spreadsheet call
takes effect but its response or the Dex result is lost, a retry can repeat
the provider call.

## Verify the source

```sh
go test ./...
go vet ./...
dexcli visualize budget/revision_flow.go --json --lint app --out -
```
