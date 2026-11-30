# Meter readings with Dex (Go)

- `meter/flow.go` – `MeterReadingsFlow`, one run per meter (Flow ID `meter-<id>`).
- `meter/controller.go` – starts Worker + Client; `SubmitReading`, `GetProgress`, `ResolveFailedReading`.
- `meter/services.go` – service interfaces and fixed-result stubs.
- `cmd/controller` – CLI: `demo`, `submit`, `progress`, `resolve`.

Run: `dexcli dev -open=false` then `go run ./cmd/controller demo`.
Check the graph: `dexcli visualize meter/flow.go --schema-version 2.0 --json --out /tmp/viz/meter`.

Design: the first reading of a burst starts the run; later readings are queued by the
`AcceptReading` RPC. One Step chain (add to consumption -> leak check -> next) handles
them in arrival order. The leak-check Step closes the run with
`ForceCompleteIfChannelsEmpty`, so a reading accepted while the last one finishes keeps
the run alive instead of being lost. If the RPC finds no open run, the controller
starts a new one. A quiet meter has no run, no Timer, no wait.

Assumptions: a meter's reading is a repeat when its sequence is among the last 1000 handled
in the run (repeats across runs are absorbed by the consumption service; the leak check may
run again). Progress counts (`handledCount`, `waitingCount`) are per run. A reading failing
after 5 attempts parks the run as `needs-attention`; the Action "Resolve failed reading"
(`meter.resolve-failed-reading`) retries or skips it. Authorization is not enforced by the
controller. A closed run's retained status is stale; the Flow output is the handled count.
