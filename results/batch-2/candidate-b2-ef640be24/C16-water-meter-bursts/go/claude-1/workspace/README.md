# Meter readings (Dex, Go)

- `meter/flow.go` – `MeterReadingsFlow`: one run per meter (Flow ID `meter-<id>`), only while received readings are unhandled.
  `awaitReading` → `addConsumption` → `checkLeak`, looping; `checkLeak` closes the run atomically when the queue is empty
  (`ForceCompleteIfChannelsEmpty`), so a quiet meter has nothing running.
- `meter/submit.go` – `SubmitReading`: publish to the open run via RPC, else start a run with the reading as start input
  (reuse allowed when not running, request ID from meter+sequence); loops on a lost start/close race.
- `cmd/controller` – starts the Worker, submits a burst (with a resend), reads progress (done / waiting / last sequence).

Run: `dexcli dev` in one terminal, then `go run ./cmd/controller -burst 50`.
Progress: RPC `GetMeterProgress`, and Dex Web shows the indexed `readings-done` count.
Validate graph: `dexcli visualize meter/flow.go --schema-version 2.0 --json --lint app --out -`.
