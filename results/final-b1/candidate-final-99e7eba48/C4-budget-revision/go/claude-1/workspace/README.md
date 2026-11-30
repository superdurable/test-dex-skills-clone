# Quarterly budget revision round (Dex, Go)

One Flow run (`RevisionRoundFlow`) per round, Flow ID `revision-round-<roundID>`.

- `OpenRound` publishes a single `draft-turn` token and forks one branch per adjustment (Join `adjustment-done`).
- `CheckApproval` runs for all departments at once; a pass moves straight on.
- `AwaitDraftTurn` takes the token (critical section) -> `OpenDraft` -> `ComputeRevision` -> `SaveRevision`.
  Each stage retries on its own, 2 attempts. Every exit (saved, withdrawn, failed) returns the token and reports to the join.
- `CollectRoundReport` ends the round with a text report (department, outcome, applying started/finished, detail).

## Run
```
dexcli dev                               # prints the Server address (default 127.0.0.1:8801)
go run ./cmd/controller worker           # terminal 1: Worker with the fake services
go run ./cmd/controller start -round q4  # terminal 2: start (sample round or -file round.json)
go run ./cmd/controller status -round q4 # state via read-only RPC (needs a running Worker)
go run ./cmd/controller report -round q4 # waits for the end, prints the report
go run ./cmd/controller demo             # all in one process
DEX_SERVER=127.0.0.1:8801 go test ./revision   # integration test
```
Round file: `{"adjustments":[{"department":"Sales","amountCents":100,"flags":{"failOpenDraft":false,"reportObsolete":false,"failSave":false}}]}`.
Flow graph check: `dexcli visualize revision/flow.go --schema-version 2.0 --json --out DIR/round` (valid, no diagnostics).
