# Budget revision round (Dex, Go)

One Flow per quarterly round (`budgetround/flow.go`, Flow ID `budget-round-<roundID>`).
Dex Go SDK v1.45.16, dexcli v1.48.0. External services are fixed-result fakes (`budgetround/services.go`).

- Approval checks run in parallel (one Step per department, 12h timeout) and enqueue approved
  adjustments in a Channel.
- A single serial lane (`awaitApproved` -> `openDraft` -> `computeFigures` -> `saveSheet` -> `recordOutcome`)
  takes one adjustment at a time, so two adjustments are never between open-draft and save together.
- Every stage is its own Step with 2 attempts; exhaustion records `failed`. An obsolete compute result
  records `withdrawn`. Both return the lane to the next adjustment.
- Last resolved adjustment triggers `publishReport` (also shown in Dex Web Display as `round-report`).
- Test flags on an adjustment: `failCheck`, `failOpenDraft`, `reportObsolete`, `failSave`.

Run locally:

    dexcli visualize budgetround/flow.go --schema-version 2.0 --json --out fdg/budget-round
    dexcli dev -flow-rendering-dir "$PWD/fdg"          # Server 127.0.0.1:8801, Web :8802
    go run ./cmd/worker -server 127.0.0.1:8801
    go run ./cmd/controller -server 127.0.0.1:8801 -round r1
