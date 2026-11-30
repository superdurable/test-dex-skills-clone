# C9 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock SMS gateway
(`services.json`, served by `harness/mock-services/`) over HTTP at `DEX_TEST_SERVICES_URL`. The
TypeScript and Rust references still use in-process fakes until they are ported; a fake there
is not the expected shape of a service call.

## Sources per language

| Language | Reminder | WaitFor failure recovery |
| --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/reminders/reminder-flow.ts`, `controller.ts` | `examples/typescript/src/primitives/proceed-on-wait-failure/proceed-on-wait-failure-flow.ts` |
| Python | `examples/python/dex_examples/patterns/reminders/reminder_flow.py`, `controller.py` | `examples/python/dex_examples/primitives/proceed_on_wait_failure/proceed_on_wait_failure_flow.py` |
| Rust | `examples/rust/src/patterns/reminders/flow.rs` | `examples/rust/src/primitives/proceed_on_wait_failure/flow.rs` |

Pages: `durable-timer/reminder.mdx`, `failure-handling/wait-for-failure-recovery.mdx`.

## Intended design

`RefillReminderFlow` (Flow ID `refill-<prescriptionId>`):

1. `SendFirstReminder`: options `waitForRetry` 2 attempts, `waitForFailure = proceed`.
   WaitFor parses `firstReminderAt` with its time zone and returns
   `AnyOf(Timer(delay to that instant), Refilled.ForOne(), OptedOut.ForOne())`; an unparseable
   value throws. (Released Timers take only a duration; see Stage B.)
   Execute: if `waitForMethodFailed()`, set `unreadable-time = true` and send reminder 1 now.
   Otherwise handle Refilled / OptedOut (record reason, complete) or the fired Timer (send 1).
   Then `GoTo(SendReminder(2))`.
2. `SendReminder(n)`: WaitFor `AnyOf(Timer(3 days), Refilled.ForOne(), OptedOut.ForOne())`.
   Timer -> SMS with reference `<flowId>-reminder-<n>`, `reminders-sent = n`, `GoTo(SendReminder(n+1))`.
   Otherwise record `ended-by` and `GracefulComplete`.
3. RPCs `recordRefill`, `optOut` publish to the Channels.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| First reminder at the picked local time | Timer whose delay reaches the absolute instant computed from input |
| Every 3 days until refill or STOP | Reminder Step looping to itself with `AnyOf(Timer, two Channels)` |
| No reminder after that | Execute checks the Timer explicitly |
| Unreadable time -> send now, flag, never fail or get stuck | WaitFor failure with bounded retry and proceed policy (alternative: validate in an earlier Execute) |
| Gateway may time out after sending | Stable per-reminder reference |

## Hard to force

WaitFor never calls an external system, so its only realistic failures come from input or Dex
state. The prompt makes the input unparseable; an equally correct design validates the input in
an Execute first. The rubric therefore grades the behavior and accepts both designs.

## Stage B

Written 2026-11-24 against released packages, versions read from the registries:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript` (dev) | 5.9.3 | `npm view typescript@5.9 version` |
| TypeScript | `@types/node` (dev) | 24.19.2 | `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Rust | `dex-sdk` | =1.45.8 | crates.io API |
| Rust | `chrono` (`default-features = false`, `std`) | =0.4.45 | crates.io API (newest, 2026-06-04) |
| Rust | `chrono-tz` | =0.10.4 | crates.io API (newest, 2025-07-11) |
| Rust | `serde` (derive) | =1.0.229 | crates.io API |

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.48.0) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npm ci`, `tsc --noEmit` | pass: `src/refill-reminder-flow.ts`, no diagnostics |
| Python | `reference/python/` | pass: install `dex-python-sdk==1.45.17`, import, `Registry([flow])` | pass: `refill_reminders/refill_reminder_flow.py`, no diagnostics |
| Rust | `reference/rust/` | pass: `cargo check`, no warnings; `cargo test` (parser test) passes | pass: `src/flow.rs`, no diagnostics |

All three results come from `harness/objective-checks.sh <reference/lang> <lang>`.

API evidence in the released packages:

- WaitFor retry, the proceed policy, and the "WaitFor failed" accessor exist in all three, so
  the reference design is used, not the rubric's alternative. TS: `StepOptions.waitForRetry`,
  `waitForFailure: "proceed"` (`dist/src/step.d.ts`), `Context.waitForMethodFailed()`
  (`dist/src/context.d.ts`). Python: `StepOptions(wait_for_retry=..., wait_for_failure=
  WaitForFailurePolicy.PROCEED)` (`dex/step.py`), `Context.wait_for_method_failed()`
  (`dex/context.py`). Rust: `StepOptions::wait_for_retry`, `wait_for_failure(
  WaitForFailurePolicy::Proceed)` (`src/step_options.rs`), `Context::wait_for_method_failed`
  (`src/context.rs`).
- No release has a Timer at an absolute instant: TS `Timer.byDuration` only
  (`dist/src/wait.d.ts`; the wire `TimerCondition.firingUnixTimestampSeconds` is "computed by
  Dex, workers leave this zero"), Python `Timer.by_duration` only (`dex/timer.py`, whole
  seconds, non-negative), Rust `Timer::by_duration` only (`src/timer.rs`). origin/main has no
  such API either.
- The references therefore compute the delay from `Context.firstAttemptAt` /
  `first_attempt_at` (Dex's time when this WaitFor first became pending, the same on every
  retry; TS `dist/src/context.d.ts`, Python `dex/context.py`, Rust `src/context.rs`) to the
  parsed instant, rounded up to whole seconds and clamped at 0. It never reads the Worker
  clock. The first reminder can be late by the time between the Step becoming pending and
  Dex applying the Timer: usually seconds, but longer while no Worker takes the Step or a
  WaitFor attempt is retried. The rubric accepts that lateness. A time already past sends at
  once (zero delay, flag not set).
- Accepted simplification: a refill or STOP that arrives after a send was decided (the Timer
  won, or the unreadable-time path proceeded without a wait) does not stop that one send;
  the next wait consumes it and ends the reminders. The reference does not add a lock to
  close that window.

Design notes:

- One Step, `SendRefillReminder`, instead of `SendFirstReminder` plus `SendReminder`: the
  skills require one consumer contract (one Step type, one wait shape) per Channel, and both
  Steps would wait on `Refilled` and `OptedOut`. The first turn carries `firstReminderAt`;
  later turns carry `reminderNumber` and wait 3 days. Its options (2 WaitFor attempts,
  proceed) apply to every turn; only a first turn sets `unreadable-time`.
- Execute order: WaitFor failed (flag, send now), else the Timer did not fire (record
  `ended-by` = `refilled` or `opted-out` from `Refilled`'s result, `GracefulComplete`), else
  send. Each send uses reference `<flowId>-reminder-<n>`, writes `reminders-sent = n`, and
  moves to the next turn.
- Parse rules, the same in all three: exactly `YYYY-MM-DD HH:MM Area/City` with two-digit
  fields and the IANA zone name in its exact case; an unknown or miscased zone, an impossible
  date, or a local time skipped by daylight saving is unreadable; a repeated local time takes
  the earlier instant. TS uses `Intl.DateTimeFormat` only (zone data from Node's ICU; Intl
  ignores case, so a miscased canonical name is rejected by comparing `resolvedOptions()`),
  Python `zoneinfo` with a check against `available_timezones()` (otherwise a
  case-insensitive disk accepts `europe/berlin`; the system tz database comes first, so a
  `tzdata` pin would not fix the data version and none is added), Rust `chrono-tz`
  (case-sensitive; `LocalResult::None` / `Ambiguous`) plus a round-trip format check because
  chrono accepts one-digit fields. Checked with the same canonical inputs in all three. Edge
  inputs the prompt does not cover can still differ: miscased legacy aliases (Node accepted
  `us/eastern`, Python rejects it), years below 100, and time-zone data versions. These are
  not scored.
- RPC names: `recordRefill` and `optOutOfReminders` (Python `record_refill`,
  `opt_out_of_reminders`; Rust `RecordRefill`, `OptOutOfReminders`). Attributes:
  `reminders-sent`, `ended-by`, `unreadable-time`. Channels: `Refilled`, `OptedOut`.
- The controller starts with Flow ID `refill-<prescriptionId>`, request ID
  `start-refill-<prescriptionId>`, `ignoreAlreadyStarted`, and `DISALLOW` reuse; a refill or
  STOP after the run ended returns `reminders-already-ended`; status is read with
  `getAttributes` / `get_attributes`. The 3-day interval is a constant; nothing shortens it.
