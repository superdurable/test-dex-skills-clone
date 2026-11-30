# C4 reference sources

Commit read: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c` (2026-11-23).
No runtime smoke step is planned. The pattern directories have no controller; the client
calls come from the integration tests listed below.

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock approval and
spreadsheet services (`services.json`, served by `harness/mock-services/`) over HTTP at
`DEX_TEST_SERVICES_URL`. The TypeScript and Go references still use in-process fakes until they
are ported; a fake there is not the expected shape of a service call.

## TypeScript

- `examples/typescript/src/patterns/critical-section/contract-edit-flow.ts`
- Client usage: `examples/typescript/test/integ/control-structure-patterns.test.ts`

## Python

- `examples/python/dex_examples/patterns/critical-section/contract_edit_flow.py`
- Client usage: `examples/python/tests/integ/test_control_structure_patterns.py`

## Go

- `examples/go/patterns/critical-section/workflow.go`
- Client usage: `examples/go/integ/control_structure_patterns_test.go`

## Adaptations (all languages)

1. Rename: `ContractEditFlow` -> `BudgetRevisionFlow`; `ContractEdit` -> `BudgetAdjustment`
   (department, amount; the TypeScript and Go references still carry the test flags
   `failOpenDraft` and `failSave`, the Python one does not); `StartContractEdits` -> `StartRevisionRound`;
   `EnterContractEdit` -> `EnterBudgetRevision`; `EditContract` -> `ComputeRevisedFigures`;
   `SaveContractEdit` -> `SaveRevisedSheet`; `ReleaseContractEditToken` -> `ReleaseBudgetToken`;
   `FinishContractEdits` -> `FinishRevisionRound`; Channels `budgetToken`, `adjustmentFinished`.
2. Add (not in the example): a `CheckAdjustment` Step per branch before the handoff; the fork
   goes to it, and it moves to `EnterBudgetRevision`. Needed because the prompt forces
   concurrent work outside the section.
3. Add an `OpenRevisionDraft` Step between the handoff and compute (the example's handoff does
   no work and `EditContract` is the first protected Step). The flag `shouldFailHandoff`
   becomes `failOpenDraft` (TypeScript and Go; in Python the provided spreadsheet service can be
   unavailable instead); `shouldWithdraw` -> obsolete result from compute (Python: the
   provided service's `obsolete` answer); `shouldFailEdit` -> `failSave` (TypeScript and Go;
   Python: the service can be unavailable). Every section Step keeps `maximumAttempts: 2` and the
   proceed-to `ReleaseBudgetToken` route.
4. Replace the `sleep` calls with calls to the spreadsheet service: the provided mock services
   in Python, fake functions that return fixed results in TypeScript and Go.
5. Controller: a minimal start plus wait-for-output, adapted from the integration test calls.

## Stage B

Written 2026-11-23 against released packages, versions read from the registries:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript` (dev) | 5.9.3 | `npm view typescript@5.9 version` |
| TypeScript | `@types/node` (dev) | 24.19.2 | `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Go | `github.com/superdurable/dex/sdk-go` | v1.45.16 | `go list -m -versions` |
| Go | `github.com/superdurable/dex/blob-cache-go` | v0.1.2 | `go list -m -versions` (also required by sdk-go v1.45.16) |

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.47.20) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npm install`, `npx tsc -p tsconfig.json --noEmit` | pass: `dexcli visualize src/budget-revision-flow.ts --schema-version 2.0 --json --open=false --out <tmp>/x`; `valid: true`, no diagnostics |
| Python | `reference/python/` | pass: `uv venv .venv`, `uv pip install dex-python-sdk==1.45.17`, import of `budget_revision.budget_revision_flow` and `budget_revision.controller`, `Registry([flow])` built, `python -m compileall -q budget_revision` | pass: `dexcli visualize budget_revision/budget_revision_flow.py --python .venv/bin/python --schema-version 2.0 --json --open=false --out <tmp>/x`; `valid: true`, no diagnostics |
| Go | `reference/go/` | pass: `GOWORK=off go mod tidy`, `go build ./...`, `go vet ./...` | pass: `dexcli visualize workflow.go --schema-version 2.0 --json --open=false --out <tmp>/x`; `valid: true`, no diagnostics |

Notes:

- Every adjustment's check failure goes to an added `RecordFailedCheck` Step, which records
  "failed" without touching the turn, so the report still counts every adjustment.
- Go: the FDG 2.0 analyzer requires `GetRPCs`, `GetDexSummary`, and `GetDexDisplay` in the Flow
  file. They return empty maps; the report is the completion output. It also needs the
  `ExecuteFailure` route written inline in each `GetStepOptions` (a shared helper made
  `ReleaseBudgetToken` look unreachable), and `ReleaseBudgetToken` in its own group.
- The report is read with `waitForFlow` plus `singleOutput` / `single_output` /
  `DecodeSingleOutput`; the dead-end branches produce no output, so exactly one completion exists.
