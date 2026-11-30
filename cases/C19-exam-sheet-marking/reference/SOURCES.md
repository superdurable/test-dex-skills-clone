# C19 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock scoring service
(`services.json`, served by `harness/mock-services/`) over HTTP at `DEX_TEST_SERVICES_URL`
(`scoring_service.py`). The TypeScript and Java references (`scoring-service.ts`,
`FakeScoringService.java`) still use in-process fakes until they are ported; a fake there is not
the expected shape of a service call.

## Sources per language

| Language | Short-lived parent | Child, controller |
| --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/parallel-subflows/parallel-subflows.ts` (short-lived part) | same file; `controller.ts` |
| Python | `examples/python/dex_examples/patterns/parallel-subflows/advanced_short_live_parent_flow.py` | `example_subflow.py`, `models.py`, `controller.py` |
| Java | `examples/java/src/main/java/io/superdurable/dex/patterns/parallelsubflows/AdvancedShortLiveParentFlow.java` | `ExampleSubFlow.java`, `ParentInput.java`, `ParallelSubFlowsController.java` in the same folder |

Page: `parallel-subflows/short-lived-parent.mdx`; skill `patterns.md#short-lived-parent`.

## Intended design

`GradeSheetFlow` (child): `ScoreSheet` calls the scoring service and completes with the score.

`MarkingSessionFlow` (Flow ID `marking-session-<sessionNumber>`):

1. `OpenMarkingSession(batch)`: publish the batch to `WaitingSheets`, `sheets-in-grading = 0`,
   `GoToMany(TakeNextSheet x 10)`.
2. `TakeNextSheet`: WaitFor `WaitingSheets.ForOne()`; Execute locks `sheets-in-grading`, +1,
   `GoTo(GradeSheet(sheet))`.
3. `GradeSheet(sheet)`: WaitFor `SubFlow(GradeSheetFlow, sheet)`; Execute locks the counter, -1,
   `sheets-graded += 1`; zero -> `ForceCompleteIfChannelsEmpty([WaitingSheets], fallback =
   GoTo(TakeNextSheet))`; else `GoTo(TakeNextSheet)`.
4. RPCs `sendSheet(sheet)` (refuse at 2,000 waiting), `describeSession`.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Grading is its own tracked job | Child Flow per sheet |
| At most 10 at once | 10 worker Steps |
| 2,000 waiting, then send again later | RPC size check |
| Ends by itself when idle, a sheet at that moment is not lost | Locked counter + `ForceCompleteIfChannelsEmpty` |
| After the end, refused | RPC on a closed Flow fails; controller reports it |

## Stage B

Written 2026-11-24. Example sources re-read at `origin/main`
`2746c902af3f39e91f3315ca9e8b1176aff00834`; the files listed above are unchanged in substance.
Versions read from the registries on 2026-11-24:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript` (dev) | 5.9.3 | `npm view typescript@5.9 version` |
| TypeScript | `@types/node` (dev) | 24.19.2 | `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Java | `io.superdurable:dex-sdk` | 1.45.2 | `repo1.maven.org/.../dex-sdk/maven-metadata.xml` (`<release>`) |

Files:

- TypeScript `reference/ts/src/`: `grade-sheet-flow.ts` (`GradeSheetFlow`), `marking-session-flow.ts`
  (`MarkingSessionFlow`), `scoring-service.ts`, `controller.ts`.
- Python `reference/python/exam_marking/`: `grade_sheet_flow.py`, `marking_session_flow.py`,
  `scoring_service.py`, `controller.py`.
- Java `reference/java/src/main/java/example/exammarking/`: `GradeSheetFlow.java`,
  `MarkingSessionFlow.java`, `MarkingSessionController.java`, value classes, `FakeScoringService.java`.

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.48.0) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass (`harness/objective-checks.sh`: `npm ci`, `tsc --noEmit`) | pass; both Flow files valid, 2 `start_input_unresolved` warnings |
| Python | `reference/python/` | pass (install, `compileall`, import of both Flow modules) | pass; both Flow files valid, 2 `start_input_unresolved` warnings |
| Java | `reference/java/` | pass (`mvn -q -B compile`) | pass; both Flow files valid, 4 `start_input_unresolved` warnings |

Notes:

- Each Flow is in its own file, so `dexcli visualize` needs no `--flow`.
- `GradeSheet` locks all three counters (`sheetsInGrading`, `sheetsGraded`, `sheetsGradingFailed`), and
  `TakeNextSheet` declares the same locks, so the counter change and the
  `ForceCompleteIfChannelsEmpty` decision never race. A failed grading job is counted in
  `sheetsGradingFailed` (markers regrade it by its grading number, the child Flow ID) and still
  frees its slot.
- The controller refuses a first batch that is empty or larger than 2,000 sheets. If the Flow is
  started with an empty batch anyway, `OpenMarkingSession` returns `ForceCompleteIfChannelsEmpty`
  with `StartGradingWorkers` as the fallback, so a sheet sent before the first Step is graded.
  A non-empty batch goes to `StartGradingWorkers`, which starts the 10 workers.
- `sendSheet` and `OpenMarkingSession` lock `sheetsAccepted` (a count of accepted sheets), so
  concurrent sends cannot both pass the size check at 1,999. The controller tells the station to
  send again later on a refusal or an RPC lock conflict.
- Channel message limit (added 2026-11-26): the reference keeps up to 2,000 sheets, including
  the first batch, in one `WaitingSheets` Channel. server-zd's `limits.maxChannelMessages`
  defaults to 1,000 pending messages per Channel and is enforced for Flow runs started on
  server-zd 0.1.38 or later (`docs/reference/server/configuration.mdx`). On such a server the
  reference needs that limit raised to at least 2,000, or two waiting Channels. A solution that
  uses two Channels, or raises the limit and says so, is correct (rubric item 4).
- The controller maps the RPC errors for a closed Flow (`FlowNotActiveOrNotFound`, `FlowNotFound`,
  `FlowClosing`) to "session ended" and never restarts a session: the start uses the default ID
  reuse policy. After the end, the counts come from the Client Attribute read with `waiting = 0`.
