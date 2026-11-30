# C10 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock consulate portal
and notification services (`services.json`, served by `harness/mock-services/`) over HTTP at
`DEX_TEST_SERVICES_URL`. The TypeScript and Java references still use in-process fakes until
they are ported; a fake there is not the expected shape of a service call.

## Sources per language

| Language | Polling | Execute failure recovery | Graceful timeout | Stream read |
| --- | --- | --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/polling/polling-flow.ts`, `controller.ts`, `fake-job-service.ts` | `examples/typescript/src/patterns/recovery/failure-recovery-flow.ts` | `examples/typescript/src/patterns/timeout/flow-graceful-timeout.ts`, `controller.ts` | `examples/typescript/src/primitives/stream/controller.ts` |
| Python | `examples/python/dex_examples/patterns/polling/polling_flow.py`, `controller.py`, `job_service.py` | `examples/python/dex_examples/patterns/recovery/failure_recovery_flow.py` | `examples/python/dex_examples/patterns/timeout/flow_graceful_timeout.py` | `examples/python/dex_examples/primitives/stream/controller.py` |
| Java | `examples/java/src/main/java/io/superdurable/dex/patterns/polling/PollingFlow.java`, `PollingPatternController.java`, `FakeJobService.java` | `.../patterns/recovery/FailureRecoveryFlow.java`, `RecoveryController.java` | `.../patterns/timeout/FlowGracefulTimeout.java`, `TimeoutController.java` | `examples/java/src/main/java/io/superdurable/dex/primitives/stream/StreamController.java` |

Pages: `polling.mdx`, `failure-handling/execute-failure-recovery.mdx`,
`failure-handling/graceful-timeout.mdx`, `responsive-update/stream.mdx`.

## Intended design

`VisaApplicationFlow` (Flow ID `visa-<applicationNumber>`, started with a 14-day Flow timeout
and the handler policy):

1. `SubmitToConsulate`: portal submit with reference `<flowId>-submit`; retry 5 attempts;
   `ExecuteFailure` -> `RecordSubmissionFailed` (status, notify staff, `ForceFail`).
   Success: store `case-number`, then `GoToMany(AwaitSecurityCheck, WatchSecurityCheckDeadline)`.
2. `AwaitSecurityCheck` (the polling Step from the example): loop: lookup with a short
   timeout; unchanged -> heartbeat, sleep; changed -> `CheckStatusChanges` Stream write, then
   `GoTo(RecordCheckStatus)`. No lock. Unlimited attempts with capped backoff inside a 3-day
   retry total duration, so transient lookup errors never decide the outcome; the watchdog does.
3. `RecordCheckStatus` (short, locks `application-status`): unless the check is already
   overdue, writes `check-status` for every change; received or in review -> back to
   `AwaitSecurityCheck` with the committed status; approved -> publish `SecurityCheckFinished`,
   `GoTo(AwaitPickupSlot)`; refused -> publish `SecurityCheckFinished`, complete as refused.
4. `WatchSecurityCheckDeadline` (locks `application-status`): WaitFor
   `AnyOf(Timer(3 days), SecurityCheckFinished.ForOne())`. Timer and the check still open ->
   `check overdue`, notify staff, `ForceFail`; otherwise `DeadEnd`. A Timer that ties with a
   finished message wins by canonical order, finds the status changed, and ends; the leftover
   internal message is harmless.
5. `AwaitPickupSlot`: WaitFor `PickupSlotChosen.ForOne()`; Execute records the slot, completes.
6. Timeout handler: status `expired`, withdraw the case if `case-number` is set (reference
   `<flowId>-withdraw`), notify the traveler.
7. RPC `choosePickupSlot(slot)`.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Portal reference, refuses after 5 tries -> record and notify | Idempotent submit, retry 5, `ExecuteFailure` route |
| Check takes hours to 3 days, no notice, status lookups only | Polling Step with heartbeat (reference) or WaitFor Timer polling |
| Not finished within 3 days -> check overdue | Deadline watchdog Step: 3-day Timer raced with a check-finished Channel |
| Current status seen live, updated on change, current status on open | `check-status` Attribute committed for every change, plus a Stream on change (the reference's choice; an Attribute match on `check-status` passes equally) |
| 14 days by law, even during the check | Flow timeout with handler |

## Stage B

Written 2026-11-24 against released packages, versions read from the registries. Examples read at
`origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834`; the source files listed above are
unchanged since `e3a1fd393`.

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript` (dev) | 5.9.3 | `npm view typescript@5.9 version` |
| TypeScript | `@types/node` (dev) | 24.19.2 | `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Java | `io.superdurable:dex-sdk` | 1.45.2 | Maven Central `maven-metadata.xml` `<release>` |

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.48.0) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npm ci`, `npx tsc -p tsconfig.json --noEmit`; built to `/tmp` and `new Registry([flow])` constructed under Node | pass: `src/visa-application-flow.ts`; `valid: true`, no diagnostics |
| Python | `reference/python/` | pass: `uv pip install -e .`, `compileall`, import of `visa_filing.visa_application_flow`; `Registry([flow], allow_async_handlers=True)` built | pass: `visa_filing/visa_application_flow.py`; `valid: true`, no diagnostics |
| Java | `reference/java/` | pass: `mvn -q -B compile`; `new Registry(List.of(flow))` constructed from a `/tmp` check class | pass: `VisaApplicationFlow.java`; `valid: true`, no diagnostics |

All three were run through `harness/objective-checks.sh <dir> <lang>`.

API check in the released artifacts (all present, nothing substituted):

| Need | TypeScript 1.45.16 (`dist/src/*.d.ts`) | Python 1.45.17 (`site-packages/dex`) | Java 1.45.2 (`javap` on the jar) |
| --- | --- | --- | --- |
| Flow timeout and handler policy at start | `StartFlowOptions.timeoutMs`, `timeoutPolicy`, `timeoutHandlerOptions`; `FlowTimeoutPolicy.HANDLER` (`options.d.ts`) | `StartFlowOptions.timeout`, `timeout_policy`, `timeout_handler_options` (`flow_options.py`) | `StartFlowOptions.Builder.timeout`, `timeoutPolicy`, `timeoutHandlerOptions`; `FlowTimeoutPolicy.HANDLER` |
| Timeout handler on the Flow | `Flow.handleTimeout?(context: AsyncContext)` (`flow.d.ts`) | `Flow.handle_timeout`, `async def` allowed with `AsyncWorker` (`flow.py`, `_async_worker_dispatcher.py`) | `Flow.handleTimeout(Context)` default method |
| Initial Attribute at start | `InitialAttribute.of` | `StartFlowOptions.with_attribute` | `StartFlowOptions.Builder.addAttribute` |
| Stream write from a Step | `Stream.write(context, value)` (`stream.d.ts`) | `Stream.write(context, value)` | `Stream.write(Context, T)`, `Context.writeStream` |
| Client Stream reads | `readStream(flowId, stream, resumeToken, timeoutMs)`, `listStreamMessages`, `LongPollTimeoutError` | `read_stream(..., resume_token, timeout)`, `list_stream_messages`, `LongPollTimeoutError` | `readStream(String, Stream, String, Duration)`, `listStreamMessages`, `LongPollTimeoutException` |
| Retry total duration | `RetryPolicy.totalDurationMs` (`step.d.ts`) | `RetryPolicy.total_duration` | `RetryPolicy.Builder.totalDuration` |
| Method and heartbeat timeouts | `executeMethodTimeoutMs`, `heartbeatTimeoutMs` | `execute_method_timeout`, `heartbeat_timeout` | `StepOptions.Builder.executeMethodTimeout`, `heartbeatTimeout` |
| Heartbeat and checkpoint | `AsyncContext.recordHeartbeat`, `Context.getLastHeartbeatValue` (`context.d.ts`) | `AsyncContext.heartbeat`, `get_last_heartbeat_value` (`context.py`) | `Context.recordHeartbeat(Object)`, `getLastHeartbeatValue(Class)` |
| Commit of Attribute writes during Execute | none: writes are staged and commit with the decision (`persistence.d.ts`, `step.md`) | none | none (`Context` has no commit method) |

Design notes (phase B decisions):

- **check-status Attribute: a short commit Step per change.** An Execute's Attribute writes
  commit only with its decision; there is no mid-Execute commit API. So the polling Step returns
  on every observed change, and `RecordCheckStatus` commits `check-status` (received, in review,
  approved, refused) under the `application-status` lock, then resumes polling. Because each
  return starts a new polling method call, Step options cannot hold the 3-day bound; the
  `WatchSecurityCheckDeadline` Timer, started at submission, holds it.
- **Durable status commit points.** `application-status`: `in security check` (with
  `case-number`) by `SubmitToConsulate`; `awaiting pickup slot` or `refused` by
  `RecordCheckStatus`; `submission failed` by the recovery Step; `check overdue` by the
  watchdog; `pickup slot chosen` by the RPC; `completed` by `AwaitPickupSlot`; `expired` by the
  timeout handler. Before the first commit the status is absent. `RecordCheckStatus`, the
  watchdog, and the pickup RPC share the `application-status` lock, so `check overdue` and a
  finished check never both apply.
- **Fresh screen.** The controller reads the Attributes (the record, current for every change),
  then the newest retained `CheckStatusChanges` message (`listStreamMessages`, page size 1) only
  for the resume token for `readStream`. The Stream is never the only record. Since 2026-11-26
  the prompt no longer asks for every intermediate status, so the Stream is one choice: a
  controller that waits with an Attribute match on `check-status` passes equally (rubric item 6).
- **Checkpoint.** The heartbeat value is the last status written to the Stream; a new polling
  call starts from the committed status in its input; resuming from the checkpoint reduces
  repeated Stream messages after a retry, but the checkpoint can be lost, so consumers tolerate
  a repeat. 30 s interval + 10 s call timeout <= 60 s heartbeat timeout - 10 s.
- **Accepted simplifications.** The timeout handler withdraws only when `case-number` is
  recorded, and does not wait for the portal to finish the withdrawal. The fake portal calls
  in the TypeScript and Java references are not bound to the Dex cancellation signal; the Python
  reference runs each provided-service call in a thread so the caller can cancel its wait.
- **Refused** ends with `gracefulComplete("refused")`: a business outcome, not a failure.
  `submission failed`, `check overdue`, and `expired` end with `forceFail`, as in the examples.
- **Traveler for the timeout handler.** The handler has no input, so the controller writes the
  application facts as the `visa-application` initial Attribute at start (facts, not a status).
  The handler withdraws only when `case-number` is set, with reference `<flowId>-withdraw`;
  every notification has a stable key (`<flowId>-submission-failed`, `-check-overdue`,
  `-expired`), so the recovery Steps and the handler are safe to repeat. This describes the
  TypeScript and Java fakes. In Python, the provided portal withdraws by case number (a repeat
  changes nothing) and the notification services take no reference or key, so a repeated
  notification is sent again.
- **Pickup RPC** `choosePickupSlot` locks `application-status`, accepts only `awaiting pickup
  slot`, sets `pickup slot chosen`, and publishes to `PickupSlotChosen`; a second choice is
  rejected with a typed error the controller maps to `false`.
- Absent Attributes: TS `Attribute.get` returns `undefined` for a string codec
  (`invocation-context.js` `defaultValue`); Java 1.45.2 returns `defaultValue(Class)`, `null` for
  `String` (`javap -c` on `InvocationContext.getAttributeValue`). The timeout handler's
  no-case-number branch and the RPC's pre-submission check rely on this.
- Python: async Steps and the async handler need `Registry([flow], allow_async_handlers=True)`;
  `Attribute.get` returns `None` for an absent value in 1.45.17 (`_invocation_context.py`
  `_default_value`), although its docstring says `KeyError`; the small reader handles both.
- Java: the start input record `VisaApplication` is nested in `VisaApplicationFlow`, so the
  analyzer resolves the start input type without a `start_input_unresolved` warning.
