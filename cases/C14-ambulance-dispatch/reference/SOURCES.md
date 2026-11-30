# C14 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock geocoding,
station directory, rostering, and dispatch services (`services.json`, served by
`harness/mock-services/`) over HTTP at `DEX_TEST_SERVICES_URL`. The TypeScript and Rust
references still use in-process fakes until they are ported; a fake there is not the expected
shape of a service call.

## Sources per language

| Language | First win | Cancelling partial join |
| --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/parallel/parallel-step-flows.ts` (first-win part) | `examples/typescript/src/patterns/workflow-patterns/partial-joins.ts` |
| Python | `examples/python/dex_examples/patterns/parallel/first_win_parallel_steps_flow.py` | `examples/python/dex_examples/patterns/workflow_patterns/partial_joins.py` |
| Rust | `examples/rust/src/patterns/parallel/parallel_step_flows.rs` (first-win part) | `examples/rust/src/workflow_patterns/partial_joins.rs` |

Pages: `parallel/first-win.mdx`; skill `patterns.md#partial-join-and-reset` and
`patterns.md#control-structures` (Fork and join row). No docs page exists for partial joins.

## Intended design

`AmbulanceDispatchFlow` (Flow ID `incident-<incidentNumber>`):

1. `StartLocating`: `GoToMany(LocateAddress(provider) x 3)`.
2. `LocateAddress(provider)`: bounded retry; `ExecuteFailure` -> `RecordProviderFailure`
   (`DeadEnd`). Success: write `location`, `location-provider`; `GoTo(AskStations(location))`
   with sibling cancel of `LocateAddress`.
3. `AskStations`: asks the station directory for the five nearest (a fixed list in the TypeScript and Rust fakes); forks `StationCrews` Join round 1 with five
   `RequestCrew(station)` branches and `AcceptFirstTwoCrews`.
4. `RequestCrew(station)`: rostering call; `endBranch(round, crew)`.
5. `AcceptFirstTwoCrews`: WaitFor `forBranches(round, 2)`; Execute reads the two results,
   `GoTo(DispatchCrews(crews))` with sibling cancel of `RequestCrew`.
6. `DispatchCrews`: dispatch call per crew with reference `<flowId>-crew-<stationId>`; write
   `dispatched-crews`; complete.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Three providers, billed while open, first location used, others ended | First-win `GoToMany` + sibling cancel |
| A failing provider is given up, others still count | `ExecuteFailure` route that ends the branch |
| Five stations asked, two answers dispatch, rest withdrawn | Join `forBranches(2)` + cancel siblings |
| Later answers ignored | No reset of a cancelling round |
| Dispatch may time out, never twice | Stable per-crew reference |

## Not graded

The non-cancelling reset variant of Partial join and reset (late results collected by the next
round's split Step) is not forced by this business: the prompt requires withdrawing the other
requests. It stays uncovered as a graded core; see the README coverage table.

## Stage B

Written 2026-11-24. Example sources re-read at `origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834`
(the paths above are unchanged), plus `examples/python/dex_examples/patterns/workflow_patterns/multiple_instances.py`
(WCP-35, a cancelling partial join over a runtime list) and
`examples/rust/src/workflow_patterns/multiple_instances/instance_creation.rs` (boxed branch builders
over a runtime list). Reference code: `reference/ts/`, `reference/python/`, `reference/rust/`. Each
has the Flow, service clients (Python: HTTP calls to the provided services; TypeScript and Rust:
in-process fakes), and a controller (report the incident, read the dispatch view).
The prompt has no user action besides reporting an incident.

Package versions, read from the registries on 2026-11-24:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript`, `@types/node` (dev) | 5.9.3, 24.19.2 | `npm view` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON |
| Rust | `dex-sdk` | =1.45.8 | crates.io API (`max_version`) |
| Rust | `serde` (derive) | 1.0.229 | `Cargo.lock` |

`harness/objective-checks.sh <abs path> <lang>` with dexcli v1.48.0 (schema 2.0):

| Language | Result |
| --- | --- |
| TypeScript | `{"compile": "pass", "visualize": "pass", "flowFiles": ["src/ambulance-dispatch-flow.ts"], "diagnosticCodes": {}}` |
| Python | `{"compile": "pass", "visualize": "pass", "flowFiles": ["ambulance_dispatch/ambulance_dispatch_flow.py"], "diagnosticCodes": {}}` |
| Rust | `{"compile": "pass", "visualize": "pass", "flowFiles": ["src/flow.rs"], "diagnosticCodes": {}}`; `cargo check --all-targets` has no warnings |

Every graph has the transitions StartLocating -> LocateAddress, LocateAddress -> AskStations with a
cancel of LocateAddress, the failure route LocateAddress -> RecordProviderFailure, AskStations ->
RequestCrew and AcceptFirstTwoCrews, and AcceptFirstTwoCrews -> DispatchCrews with a cancel of
RequestCrew.

Design notes (judgment):

- Attributes: `incident-location`, `location-provider`, `dispatched-crews`; Join `crew-offered`.
  The winning lookup writes the location and provider in the same commit as the sibling cancel.
- `LocateAddress`: 5-minute execute timeout and heartbeat timeout (a provider can stay silent for a
  few minutes; the default heartbeat timeout is one minute), 3 attempts, then
  `RecordProviderFailure`, which only logs and `DeadEnd`s. It writes no shared Attribute, so the
  failing branches never contend. When all three providers fail the run has no running Step; the
  prompt does not say what should happen (not graded).
- `RequestCrew`: 10-minute execute and heartbeat timeouts and the default retry policy (the station
  never declines). The service clients receive the Step's cancellation signal (`cancellationSignal`,
  `is_cancellation_requested`, `is_cancelled`) so a canceled lookup or crew request closes its call.
  In Python, closing the HTTP connection ends or withdraws the request at the provided service.
- `DispatchCrews` dispatches both crews in one Execute with the reference
  `<flowId>-crew-<stationId>`; a retry after a timeout repeats both calls and the service drops the
  repeat. It writes `dispatched-crews` and completes with the same list.
- Rust: the analyzer reports `dynamic_step_target` when a branch-builder chain starts from a call to a
  function defined in another file, so the station lookup is a method on a unit struct
  (`StationDirectory.nearest_stations`), which it accepts. Steps are unit structs and the Rust fakes are
  free functions, so the Step targets stay static.
