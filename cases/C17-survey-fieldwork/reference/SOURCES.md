# C17 reference sources

Commit read: `origin/main` `764e53642c6aaf6b74f060dc9f8146fcaff4258a` (2026-11-25). The example
sources last changed at `140b8bdb217ca74be5238f5d588e6ab39b3b4650`.

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock panel service
(`services.json`, served by `harness/mock-services/`) over HTTP at `DEX_TEST_SERVICES_URL`
(`panel_service.py`). The TypeScript and Go references still use in-process fakes until they
are ported; a fake there is not the expected shape of a service call. The test runs described
below (2026-11-24 to 2026-11-25) used those earlier fakes and stand-ins.

## Sources per language

| Language | Parent (study) | Child (fieldwork) | Controller |
| --- | --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/child-flows-business-identity/order-fulfillment-flow.ts` | `shipment-flow.ts` | `controller.ts` |
| Python | `examples/python/dex_examples/patterns/child-flows-business-identity/order_fulfillment_flow.py` | same file | `controller.py` |
| Go | `examples/go/patterns/child-flows-business-identity/order_fulfillment_flow.go` | same file | `controller.go` |

Page: `design-patterns/subflows/child-flows-with-business-identity.mdx`.
Skill: `dex-app-builder/references/core/flow.md#child-jobs-with-their-own-identity`, the rule
"Child jobs with their own identity are top-level Flows" in `SKILL.md`, and `subflow.md` (a child
with its own business identity is a top-level Flow, not a SubFlow).

## Intended design

`FieldworkFlow` (top-level, Flow ID = fieldwork number):

- `RunFieldwork` asks the panel service and commits the indexed `fieldworkResponseCount`
  Attribute. `ReportFieldworkResult` then reports to the study's RPC and completes.
  Python (changed 2026-11-27): the panel service runs fieldwork as a job. `RunFieldwork` starts
  it for the fieldwork number with `<fieldwork number>/<run ID>` as the start reference, so a
  retried run starts the panel fieldwork again; `WatchPanelFieldwork` waits a durable 6-hour
  Timer, looks up the status, and loops while it is running, then commits the count (or fails
  the Flow on a panel failure). `EndStoppedFieldwork` calls the panel stop before it ends the
  run, so a study's stop also ends the payments. The TS and Go fakes still answer at once.
- The indexed `fieldworkAssignmentKey` Attribute is the persisted business identity that a study
  checks before it claims a run that another start created.
- The `StopFieldworkRun` RPC ends the run through its own Steps (`EndStoppedFieldwork`, which
  fails the run with "stopped: ..."). It does so only when the request names this run's ID.

The fieldwork number is `fieldwork-<UTF-8 byte length of studyNumber>-<studyNumber>-<panelId>`.
The length prefix keeps (`A-B`, `C`) and (`A`, `B-C`) apart, and the unit is the same in every
language. For example, `😀` gives `fieldwork-4-😀-p`.

### Addressing the claimed run

Tying fieldwork to the claimed run ID is this reference's own business choice, not a
requirement (owner, 2026-11-26). A study that follows the fieldwork number and reads or stops its
latest run passes equally; see "Run ties" in the rubric.

At the pinned versions, none of the three SDKs takes a run ID on `DescribeFlow`, `GetAttributes`,
or `StopFlow`. All three read or stop the latest run of a Flow ID. The Go and TypeScript RPC
invoke calls also have no run ID; Python's has one. The references address the claimed run
another way:

- Status and count: `SearchFlows` with `RunId = '<claimed run ID>'`. A search entry carries that
  run's status and its indexed Attributes, so the count comes from `fieldworkResponseCount`. A run
  that search does not show yet counts as still running.
- Claim: `DescribeFlow` gives the latest run. Its search entry must carry the request's
  `fieldworkAssignmentKey` before the study claims it.
- Stop: the study invokes `StopFieldworkRun` with the claimed run ID. A replacement run receives
  the RPC but ignores it, so it is never touched. This follows the skill rule "give it a stop RPC
  that ends it through its own Steps instead of StopFlow".
- Stop source: the study's stop Request ID is `stop:<study Flow ID>:<run ID>`. The RPC commits it
  in the indexed `fieldworkStopSource` Attribute with the stop. `StopRemainingFieldwork` reads the
  claimed run's terminal state and that Attribute from one search record by run ID, through one
  classification for the read before the stop and the read after a stop that did not apply: a
  matching stop source lists the run as stopped by this study, any other ended run stays an ended
  panel, and a run search does not yet show as ended makes the Step retry.

`SurveyStudyFlow` (Flow ID `study-<studyNumber>`) keeps one record per fieldwork, keyed by the
fieldwork number, with a status and the claimed run ID:

1. Admission. `StartSurveyStudy` registers every record as `pending`. It moves to
   `AwaitFieldworkAdmissions` plus one `StartFieldwork` per panel.
   - `StartFieldwork` holds no lock. It starts the fieldwork through the Client with a stable
     Flow ID and a Request ID bound to the complete request. On an already-started error it
     claims the existing run only when its indexed assignment key equals the request's.
   - `ClaimFieldwork`, under the records lock, rechecks that the record is still `pending`, then
     stores `started` with the claimed run ID, or `rejected` when there is none.
   - Either way, it publishes one message to `fieldworkAdmitted`.
   - Lock rule: the report RPC takes the records lock, so no method that holds it makes a Client
     call. Each Client call runs in an unlocked Step, and a short locked Step that rechecks the
     record and the claimed run ID commits its result.
2. Quorum. `AwaitFieldworkAdmissions` waits for every start decision. It then sets how many ended
   fieldwork close the study, counting only admitted fieldwork: all of it (full), or
   `min(ceil(n/2), admitted)` (quick).
3. Tracking. `AwaitFieldwork` waits for the report wake-up (`fieldworkReported` ChannelMap) or a
   reconcile Timer. It then reads the claimed run by its run ID through search, holding no lock.
   Only a terminal claimed run ends the record: `RecordFieldworkEnd`, under the lock, rechecks
   that the record is still `started` with that run ID, stores the terminal state, and publishes
   the one `fieldworkEnded` message. The report RPC only caches the count and wakes the tracker,
   because the child reports before it completes.
4. Close. `CloseSurveyStudy` waits `fieldworkEnded.ForN(needed)`. Under the lock it commits the
   stop list: every claimed, unfinished record becomes `stopping`, so later reports and end
   records leave it alone. `StopRemainingFieldwork`, holding no lock, reads each run on the list
   and asks the ones that still run to stop through `StopFieldworkRun`.
   - A stopped run is recorded as stopped.
   - A run that had already ended is recorded with its terminal state.
   - If search does not show that state yet, the Step retries.
   - `FinishSurveyStudy`, under the lock, writes each outcome whose record is still `stopping`
     with the same run ID, then closes with the report.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Fieldwork is its own job, looked up, retried, and stopped by its own number; others start it | Top-level Flow, Flow ID = fieldwork number, started by a Step through the Client; the study tracks only the run it claimed, so the team's own stops and retries never mix up runs |
| A study starts fieldwork on all its panels | One unlocked `StartFieldwork` per panel; stable Flow ID and Request ID; run ID claimed by `ClaimFieldwork` under the lock |
| Full study closes when every fieldwork ended, failures listed | Admission gate, then `ForN(admitted)` on confirmed terminal runs; reconcile for failures, timeouts, and team stops |
| Quick study closes at half | `ForN(min(ceil(n/2), admitted))` on one message per distinct confirmed ended run |
| Remaining fieldwork must be stopped | `CloseSurveyStudy` commits the stop list; `StopRemainingFieldwork` stops every listed run that still runs, through the run-checked `StopFieldworkRun`; `FinishSurveyStudy` records the outcomes and closes |
| Ends on its own after 30 days | Each start sets a 30-day Flow timeout; a closing parent never stops its children |

## Hard to force

The skill rule names the trigger directly: a child job that people look up, retry, or stop by
its own number, or that something other than the parent can start, is a top-level Flow. The
prompt states every part of that trigger, so the rubric passes only the top-level design. A
SubFlow Condition design fails item 1 (owner decision, 2026-11-25), because a SubFlow's Flow ID
derives from its parent.

## Stage B

Rewritten 2026-11-25 against the released packages pinned on 2026-11-24 (unchanged):

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript` (dev) | 5.9.3 | `npm view typescript@5.9 version` |
| TypeScript | `@types/node` (dev) | 24.19.2 | `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Go | `github.com/superdurable/dex/sdk-go` | v1.45.16 | `go list -m -versions` |
| Go | `github.com/superdurable/dex/blob-cache-go` | v0.1.2 | required by sdk-go v1.45.16 |

Every API the references use exists in these pinned versions:

- the Client: `StartFlow` with a Request ID, ignore-already-started, an ID reuse policy, and
  initial Attributes; `DescribeFlow`; `SearchFlows`; `InvokeRPCWithOptions` with a Request ID;
- RPC results with next Steps and canceled Steps;
- indexed Attributes, AttributeMaps, ChannelMaps, and SYNC Step durability.

None of them takes a run ID on describe, read, or stop; see "Addressing the claimed run" above.
`dex-python-sdk` 1.45.17 writes Attribute values passed at start without their index, so the
Python child writes `fieldworkAssignmentKey` in its first Step (`RecordFieldworkAssignment`), and
a claim waits while a running run has no key yet. Go and TypeScript index the value passed at
start.

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.48.0) via `harness/objective-checks.sh` |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass (`npm ci`, `tsc --noEmit`) | pass; warnings only: `start_input_unresolved` x2, and `unused_resource` for `fieldworkAssignmentKey`, which is written only at start |
| Python | `reference/python/` | pass (install, compileall, import of both Flow modules) | pass; warnings only (`start_input_unresolved` x2) |
| Go | `reference/go/` | pass (`go build`, `go vet`) | pass; warning only: `unused_resource` for `fieldworkAssignmentKey`, which is written only at start |

Each language's Registry of both Flows was also built offline without errors. A main-branch
dexcli build adds one warning on the Go study Flow, `lock_requirement_not_declared` for
`fieldworkRecords`. The fix it suggests, `WritesRequireAttributeLock`, is not in sdk-go v1.45.16;
every write already holds `fieldworkRecordsLock`.

Live runs against a local `dexcli dev` (server 0.1.37), with a 3-second reconcile and a 1-second
confirm interval.

Run isolation, in all three languages, with the real Flows and a panel service that takes 20
seconds for `slow-*` panels and 8 seconds for `medium-*` panels:

- R1, replacement before the next reconcile read. The team terminated claimed run A and started
  replacement run B under the same number. The study recorded A as `terminated` (not
  `unavailable`), closed, and left B alone.
- R2, stop isolation. `StopFieldworkRun` for run A, sent while B ran, returned false, and B kept
  its state.
- R3, quick close with a claimed run still running. The close stopped exactly that run, which
  then ended `failed` ("stopped: quick study closed"). In Python the blocking stand-in panel
  service delayed the Worker, so a different panel was the one still running; the result held.
- R4, claims.
  - A same-assignment run started elsewhere completed without reporting. It was claimed, and its
    count of 7 came from search.
  - A number owned by another request was rejected and not counted.

Earlier rounds on the same server (Go, with a test-only stand-in child):

- A report sent 15 seconds before the child completed: the study recorded the panel only after the
  child completed.
- A manual stop with no report: the panel was recorded as `canceled`.
- A quick study of 9 panels while starts were still pending: 5 panels ended and 4 were stopped,
  all of them claimed runs.

Implemented design (all languages), by file:

- `fieldwork_flow` / `fieldwork-flow.ts`: `FieldworkFlow` and its parts.
  - The indexed `fieldworkResponseCount` and `fieldworkAssignmentKey` Attributes, with their
    `dex:indexed-attribute` directives.
  - `RunFieldwork` (5 attempts, then the fieldwork Flow fails; SYNC) and `ReportFieldworkResult`
    (SYNC).
  - The run-checked `StopFieldworkRun` RPC and `EndStoppedFieldwork`.
  - The report carries the run ID and uses Request ID `report:<fieldwork Flow ID>:<run ID>`.
  - A study that is gone, not active, or closing ends the attempts; other errors retry.
  - Fieldwork started directly by another team has no study and skips the report.
- `survey_study_flow` / `survey-study-flow.ts`: `SurveyStudyFlow` with `StartSurveyStudy`,
  `StartFieldwork`, `ClaimFieldwork`, `AwaitFieldworkAdmissions`, `AwaitFieldwork`,
  `RecordFieldworkEnd`, `CloseSurveyStudy`, `StopRemainingFieldwork`, `FinishSurveyStudy`, and
  the `RecordFieldworkResult` RPC. The three Steps that make Client calls (`StartFieldwork`,
  `AwaitFieldwork`, `StopRemainingFieldwork`) hold no lock.
  - Resources: `fieldworkRecords` under `fieldworkRecordsLock`, `studyReport`, and the
    `fieldworkAdmitted`, `fieldworkEnded`, and `fieldworkReported` Channels.
  - The report lists ended panels, stopped fieldwork numbers, and rejected fieldwork numbers.
- `fieldwork_client` / `fieldwork-client.ts`: every Client call the study makes on fieldwork.
  - Starting a run with its assignment key.
  - Reading the claimed run by run ID through `SearchFlows`: its status and indexed count.
  - Claiming an existing run only after checking its indexed assignment key.
  - Stopping the claimed run through `StopFieldworkRun`.
  - They live outside the study Flow file, so that file declares only its own resources
    (`resource_outside_flow_file`).
- The Client reaches the Steps through a Client provider passed to each Flow constructor, because
  the Client is built from the Registry that holds the Flows.
- Active Steps stay at most `n + 1` (501), under server-zd's default of 1,000 active Steps per
  Flow. Each Channel holds at most `n` pending messages.
- Controller:
  - `startStudy`: validates 2 to 500 panels, uses a Flow ID from the study number and a Request ID
    from the request; a different request under the same number is a conflict.
  - `readReport` (Client Attribute read) and `readFinalReport` (`waitForFlow`, then the read).
  - `startFieldworkDirectly`: another team's start, with the same identity rules and the 30-day
    timeout.
  - `lookUpFieldwork` and `stopFieldwork` act on the latest run, as the fieldwork team does in its
    own system. They are illustrations, not deliverables, and no retry entry is provided (rubric
    item 8).

Language differences:

- Python: Steps that call the Client have an async Execute and use an `AsyncClient`, so the
  Registry is built with `allow_async_handlers=True`. `FieldworkFlow` takes a provider of the
  study Flow for its RPC reference, as the example does, which avoids a circular import. Its
  child has one more Step, `RecordFieldworkAssignment`, for the index reason above.
- Go: `FieldworkFlow` takes a `PanelService` interface; `FakePanelService` implements it (the
  Python reference calls the provided panel service instead).
- TypeScript: Flow statuses map `cancelled` to the record status `canceled`, as the example does.
