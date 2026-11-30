# Parking meter → treasury ledger sync (Dex, Go)

`parkingsync/flow.go` — the process (one `ParkingSyncFlow` per sync agreement).
`cmd/controller` — minimal HTTP/JSON controller: starts the Worker and Client, starts an
agreement, triggers every operator action, reads state. External services are fixed-result fakes.

## Behaviour
- Flow ID `parking-sync-<agreementId>`; start input `{agreementId, totalExports}`.
- `scheduleExport` waits `AnyOf(export-now, skip-next, Timer(6h))`, then starts `runExport` **and** the next
  `scheduleExport` together (`GoToMany`), so a slow export (≤ 2 h per attempt) never shifts the rhythm.
  Export-now and skip-next both count as that export; the next Timer starts at that moment.
- `runExport` sums takings since the previous export and books them with the ledger reference
  `<flowId>/export-<n>` (stable per export, also across operator retries), 3 tries, then routes to
  `recordFailedExport` (records the reason) → `awaitOperatorDecision` (one Channel queue per failed export).
  Later exports continue meanwhile.
- Retry/skip are decided per failed export. The agreement completes (graceful) after the last export is
  scheduled and every export is booked or skipped; a failed export keeps its branch open.
- Operators read `GetSyncState` (exports done = booked + skipped, failed exports with reasons, every record)
  or Dex Web (Summary/Display and the Actions: export now, skip next, retry/skip failed export, permission
  `parking.sync.operate`).

## Run
```
dexcli dev                       # prints the Server address (default 127.0.0.1:8801)
FAKE_LEDGER_REJECT=2 go run ./cmd/controller      # env: DEX_SERVER_ADDRESS, CONTROLLER_ADDRESS (127.0.0.1:8090)
curl -XPOST :8090/agreements -d '{"agreementId":"A1","totalExports":360}'
curl :8090/agreements/A1                                   # state
curl -XPOST :8090/agreements/A1/export-now                 # or /skip-next
curl -XPOST :8090/fake-ledger/fix                          # "operator fixed the problem"
curl -XPOST :8090/agreements/A1/exports/2/retry            # or /skip
```
Check the graph: `dexcli visualize parkingsync/flow.go --schema-version 2.0 --json --out DIR` (valid, no diagnostics).

## Notes
- Takings of an export skipped by an operator's skip-next carry into the next export; takings of a failed
  export the operator skips are not booked.
- A request arriving in the instant the 6 h Timer fires is applied to the following export.
- The controller does no authorization; in production enforce `parking.sync.operate` at the trusted boundary.
