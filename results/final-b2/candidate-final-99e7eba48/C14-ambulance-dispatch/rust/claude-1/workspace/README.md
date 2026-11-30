# Emergency ambulance dispatch (Dex, Rust)

`dex-sdk` 1.45.8, `dexcli` 1.48 dev. One Flow run per incident (`incident-<number>`).

## Process (`src/dispatch_flow.rs`, `EmergencyDispatchFlow`)
1. **Locate**: `OpenLookups` starts three lookups in parallel (Atlas, Meridian, Compass). Each is a long
   `Execute` that polls its open request with heartbeats. `AwaitLocation` takes the first location, records
   it and the provider, and cancels the other lookups. A canceled lookup closes its request, so billing stops.
   A provider that fails 3 attempts is given up on; the others still count. If all three give up, the
   incident ends as `location_unavailable`.
2. **Ask stations**: `FindNearestStations` picks the 5 nearest and starts one `RequestStationCrew` each.
3. **Choose**: `AwaitCrewAnswers` takes the first two answers (channel order), cancels the other requests, and
   hands off to `DispatchCrews` and `WithdrawStationRequests` in parallel. Later answers are never read.
4. **Dispatch**: the reference is `dispatch:<flow id>:<crew id>`, independent of the attempt, so retries and
   timeouts after dispatching never dispatch a crew twice. After 5 failed attempts the Flow waits in
   `DispatchNeedsAttention` (status visible) until a dispatcher uses the `RetryDispatch` action.

State dispatchers see (Attributes): `incident`, `incident-status`, `location`, `location-provider`,
`dispatched-crews`, `unwithdrawn-stations` (non-empty only if a withdrawal could not be made).

## Controller (`src/controller.rs`, CLI `src/bin/controller.rs`)
`report_incident` and `retry_dispatch` are the user actions; `incident_state` reads the state. Wait helpers are included.
`controller serve | report <n> <address> | retry-dispatch <n> | state <n> | demo [n]`.
External services are fixed stand-ins in `src/services.rs`. `DEX_SERVER_ADDRESS` defaults to `127.0.0.1:8801`.

## Checks
- `./run-integration-tests.sh` starts `dexcli dev` and runs the real-server tests (3 pass).
- `dexcli visualize src/dispatch_flow.rs --language rust --json --out /tmp/fdg/dispatch` is valid with no diagnostics.

## Assumptions
- "Nearest five stations" and the crew rostering are one `CrewRoster` service.
- The first two answers committed by Dex win.
- Provider lookup keys are stable per incident and provider, so a retried attempt re-attaches to the same request.
- No custom UI; Dex Web is the dispatcher's management view. I could verify only the group and explanation
  directives for Rust (the docs were unreachable), so there are no Summary/Display views or Action metadata.
- Failing to locate, or fewer than two stations able to crew, ends the Flow as failed with a visible status.
  Only a failed dispatch has a manual retry.
- No Flow-wide timeout is set; every external wait is bounded by step timeouts and retries.
