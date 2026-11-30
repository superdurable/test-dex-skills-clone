# Budget revision round (Dex, Go)

- `budget/flow.go` – the `BudgetRevisionFlow` (one Flow per round) and its Steps.
- `budget/fakes.go` – fake approval and spreadsheet services (fixed results; test flags `failOpenDraft`, `obsolete`, `failSave` on an adjustment).
- `budget/app.go` – Worker/Client wiring and the boundary calls (start, read state, wait for report).
- `cmd/controller` – starts a round, reads state, prints the report: `go run ./cmd/controller -server <dexcli dev address> [-round ID] [-adjustments file.json]`.
- `fdg/` – analyzer output: `dexcli visualize budget/flow.go --schema-version 2.0 --json --out fdg/budget-revision-flow`.
- Test: `DEX_ADDRESS=127.0.0.1:8801 go test ./budget` (needs `dexcli dev`).

Design: each department is a parallel branch (check → take token → open draft → compute → save). A single token Channel message makes open→save exclusive; every exit (saved, withdrawn, failed) records the outcome and returns the token in one commit. Each stage has 2 attempts; Open, Compute and Save are separate Steps, so a failed save never recomputes. The last Step waits for all outcomes and writes the report (Attribute `round-report`, also the Flow output). Report times are the Server's attempt start times (`ctx.FirstAttemptAt`), not wall-clock reads.
