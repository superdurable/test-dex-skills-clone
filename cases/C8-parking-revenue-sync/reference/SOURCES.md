# C8 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock takings and
ledger services (`services.json`, served by `harness/mock-services/`) over HTTP at
`DEX_TEST_SERVICES_URL`. The TypeScript and Go references still use in-process fakes until they
are ported; a fake there is not the expected shape of a service call.

## Sources per language

| Language | Schedule | Manual recovery |
| --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/cron/cron-schedule-flow.ts` | `examples/typescript/src/patterns/intervention/manual-recovery-flow.ts`, `controller.ts` |
| Python | `examples/python/dex_examples/patterns/cron/cron_schedule_flow.py` | `examples/python/dex_examples/patterns/intervention/manual_recovery_flow.py`, `controller.py` |
| Go | `examples/go/patterns/cron/workflow.go` | `examples/go/patterns/intervention/workflow.go`, `controller.go` |

Pages: `durable-timer/cron.mdx`, `failure-handling/manual-recovery.mdx`. Skill sections: Cron
schedule, Manual recovery, Control structures ("Several waiters for one event").

## Intended design

`ParkingRevenueSyncFlow` (Flow ID `parking-sync-<agreementId>`):

1. `StartAgreement`: validate the export count, go to `WaitForNextExport(1)`.
2. `WaitForNextExport(n)`: WaitFor `AnyOf(Timer(6h), ExportNow.ForOne(), SkipNextExport.ForOne())`.
   Skip: record skipped, go to `WaitForNextExport(n+1)` (or complete on the last).
   Timer or run-now: last -> `GoTo(BookExport(n))`; else `GoToMany(BookExport(n), WaitForNextExport(n+1))`.
3. `BookExport(n)`: sums the takings and books (the provided services in Python, fakes in TypeScript and Go) with reference `<flowId>-export-<n>`;
   retry 3 attempts; `ExecuteFailure` -> `AwaitOperatorDecision(n)`. On success increments
   `exports-done` (lock) and `DeadEnd` (last one: `GracefulComplete`).
4. `AwaitOperatorDecision(n)`: Execute-free entry records `{n, reason}` in `failed-exports`
   (done by the first Execute of the failure route, reading the recovery error), WaitFor
   `AnyOf(RetryExport[n].ForOne(), SkipExport[n].ForOne())` on ChannelMaps keyed by `n`.
   Retry -> `BookExport(n)`; skip -> remove from `failed-exports`, record skipped, `DeadEnd`.
5. RPCs: `exportNow`, `skipNextExport`, `retryExport(n)`, `skipFailedExport(n)`.

Phase B decides where the failure reason is recorded (a short `RecordExportFailure` Step on the
route that then moves to the wait is acceptable) and how the last export completes while
operator waits are pending (`GracefulComplete` waits for other running Steps).

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Fixed number of exports every 6 hours from the start | One Flow, Timer wait, bounded count |
| Slow export must not shift the rhythm | `GoToMany(export, next wait)` |
| Run now / skip next | Two Channels in the schedule `AnyOf` |
| Ledger reference, exactly once | Reference from Flow ID + export number |
| Rejects after 3 tries -> operator sees which and why | Retry policy 3 + `ExecuteFailure` route + Attribute with reason |
| Retry or skip, per failed export | Keyed ChannelMap per export number |
| Later exports go on | The schedule branch is independent of the failure branch |

## Stage B

Written 2026-11-24 against released packages, versions read from the registries. Dex sources
read at `origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834`; the cron and intervention
example folders are unchanged since `e3a1fd393`.

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript` (dev) | 5.9.3 | `npm view typescript@5.9 version` |
| TypeScript | `@types/node` (dev) | 24.19.2 | `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Go | `github.com/superdurable/dex/sdk-go` | v1.45.16 | `go list -m -versions` |
| Go | `github.com/superdurable/dex/blob-cache-go` | v0.1.2 | `go list -m -versions` (also required by sdk-go v1.45.16) |

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.48.0) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npm ci`, `tsc -p tsconfig.json --noEmit` | pass: `src/parking-revenue-sync-flow.ts`, no diagnostics |
| Python | `reference/python/` | pass: venv with `dex-python-sdk==1.45.17`, imports, `Registry([flow])` built | pass: `parking_revenue_sync/parking_revenue_sync_flow.py`, no diagnostics |
| Go | `reference/go/` | pass: `GOWORK=off go mod tidy`, `go build ./...`, `go vet ./...` | pass: `workflow.go`, no diagnostics |

All three from `harness/objective-checks.sh <dir> <lang>`: `"compile": "pass"`, `"visualize": "pass"`,
`diagnosticCodes: {}`.

Points confirmed in the installed packages:

| Point | TypeScript (`dist/src`) | Python (`dex/`) | Go (`dex/`) |
| --- | --- | --- | --- |
| GracefulComplete waits for other Steps | `step.d.ts` `gracefulComplete`: "after already-scheduled Steps finish" | `step.py` `graceful_complete`: same text | `decision.go` `GracefulComplete`: "after all other active Steps finish" |
| Recovery error on the ExecuteFailure route | `context.d.ts` `Context.recoveryError?.detail` (`RecoveryErrorInfo`) | `context.py` `Context.recovery_error.detail` | `context.go` `ctx.RecoveryError().Detail` |
| Keyed ChannelMap wait | `wait.d.ts` `ChannelMap.forOne(instance)`, `results(context, instance)` | `channel.py` `ChannelMap.for_one(instance)`, `results(context, instance)` | `channel.go` `DefineChannelMap`, `ForOne(instance)`, `GetConditionResults(ctx, instance)` |
| Execute lock on the done count | `StepOptions.executeLockAttributes`, `Attribute.lock()` | `StepOptions.execute_lock_attributes`, `Attribute.lock()` | `StepOptions.ExecuteLockAttributes`, `dex.LockAttribute` |

The server reference `docs/reference/server/step-and-flow-close.mdx` ("Completion requests")
says completion begins once no Step is active, and Steps started meanwhile delay it too. A Step in
its WaitFor is active; that is why the graceful completion Condition exists. So a pending
`AwaitOperatorDecision` keeps the agreement open after the last export, and an operator retry can
still start `BookExport`. No API was missing from the pinned releases.

Notes (judgment calls):

- The count increment is a separate `RecordExportBooked` Step, not part of `BookExport`. A Step
  lock is held for the whole method call, including its retries and backoff. On `BookExport` it
  would block other exports and the skip paths for up to 2 hours per attempt.
- `exports-done` counts exports booked or skipped (scheduled skip and operator skip). Every
  writer (`WaitForNextExport`, `RecordExportBooked`, `AwaitOperatorDecision`) takes the same
  Execute lock.
- The waiting set is the AttributeMap `failed-exports` keyed by export number, holding the export
  number and the recovery error's detail. `RecordExportFailure` (the ExecuteFailure route) writes
  it; `AwaitOperatorDecision` removes it on retry and on skip. A repeated failure writes it again.
- Operators read through the read-only RPC `getSyncStatus` / `get_sync_status` / `GetSyncStatus`,
  because the Client cannot list a whole AttributeMap.
- `retryFailedExport` and `skipFailedExport` claim the export atomically: the controller passes
  an exact instance lock and load of `failed-exports/<n>` at invocation
  (`failedExportDecisionOptions` / `failed_export_decision_options` /
  `FailedExportDecisionOptions`), and the handler reads that one entry, deletes it, and
  publishes in the same commit. A later second decision for the same failure finds no entry and
  returns false; a concurrent one gets a lock conflict. Either way no leftover message can
  decide that export's next failure. Only the
  summary RPC `getSyncStatus` loads the whole map. `AwaitOperatorDecision` no longer deletes
  the entry.
- `BookExport` sets the retry total duration to 8 hours, so three 2.5-hour attempts plus
  backoff fit; the default total duration could end retries after two slow attempts.
- The schedule uses a relative 6-hour Timer per wait. Export time never shifts it
  (`GoToMany`); the small scheduling delay per occurrence is accepted, not compensated.
- Every Step after the start takes an `ExportSlot` (agreement ID, export number, export count),
  so the last export completes on each path: booked after a retry, operator skip, or scheduled
  skip of the last occurrence.
- `BookExport` sets the method and heartbeat timeouts to 2.5 hours. The TypeScript and Go
  fakes return at once, but the provided ledger service (Python) documents a booking that can run
  silent for up to 2 hours, and the default heartbeat timeout is one minute.
- Go: `GetDexSummary` and `GetDexDisplay` return empty maps, and the ExecuteFailure route is
  inline in `BookExport.GetStepOptions`, as in C4.
