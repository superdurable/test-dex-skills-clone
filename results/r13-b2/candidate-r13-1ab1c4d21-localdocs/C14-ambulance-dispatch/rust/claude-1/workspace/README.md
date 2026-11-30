# Ambulance dispatch on Dex (Rust)

Flow: `IncidentDispatchFlow` (src/dispatch/flow.rs), Flow ID `incident-<number>`.
1. `BeginIncident` fans out three `LocateAddress` lookups (one per provider). The first answer cancels the
   others (their HTTP request is dropped, closing the connection). A provider whose retries run out
   (6 attempts / 15 min) is given up on (`GeocoderGaveUp`); the others still count. All three gone -> Flow fails
   with status `location-failed`.
2. `ClaimLocation` (Attribute lock) keeps exactly one location. `FindStations` asks the directory, then starts
   one `RequestCrew` per station plus `CollectCrews`.
3. `CollectCrews` waits for 2 answers on a Channel, then cancels every other `RequestCrew` (closing their requests,
   which withdraws them) and starts `DispatchCrew`. Late answers are never consumed.
4. `DispatchCrew` dispatches one crew at a time with reference `<incident>/<station>/<crew>`; a 504 is retried with the
   same reference, so no crew is dispatched twice.

Controller (`cargo run -- <cmd>`, env `DEX_SERVER_ADDRESS` default 127.0.0.1:8801, `DEX_TEST_SERVICES_URL` required):
- `worker` – runs the Dex Worker
- `report <incident> <address>` – user action: start the process (idempotent per incident number)
- `status <incident>` – JSON: flow status, status text, location used (with provider), providers given up, dispatched crews
- `wait <incident> [secs]` – wait for completion, then print the same

Local run: `dexcli dev --dex-port 38801 --web-port 38802 --zd-data-dir .local/state --server-log-folder .local/logs --flow-rendering-dir .local/fdg --connectors-mcp=false --open=false`.

Assumptions: if fewer than two stations can answer (crew requests fail), the incident fails with status
`crews-unavailable`; a crew whose answer arrived but wasn't chosen is simply ignored. If a dispatch keeps failing
after 20 attempts the Flow fails with status `dispatch-failed` for manual follow-up. Only the incident number identifies
a report; re-reporting the same number does nothing.
