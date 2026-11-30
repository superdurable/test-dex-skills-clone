# Dispatch center (Dex, Rust)

`IncidentFlow` (src/flow.rs): one Flow per incident, Flow ID `incident-<number>`.

1. `ReceiveIncident` fans out three `LocateAddress` Steps (one per geocoding provider) and `AwaitLocation`.
   The first location published wins; its decision cancels the other lookups (cancellation drops the
   open HTTP request, ending billing). A provider that exhausts its retries goes to `LocateFailed`;
   when all three gave up the incident fails.
2. `FindStations` gets the 5 nearest stations and fans out five `RequestCrew` Steps plus `AwaitCrews`.
3. When two crews have answered, `AwaitCrews` cancels all `RequestCrew` Steps (open requests are closed,
   crews stay free) and starts two `DispatchCrew` Steps. Later answers are ignored.
4. `DispatchCrew` uses the reference `dispatch-<incident>-<crew_id>`; a 504 after apply is retried with
   the same reference, so a crew is never dispatched twice.

## Run
    dexcli dev -dex-port 8801            # or any Dex Server
    export DEX_TEST_SERVICES_URL=...     # required
    DEX_SERVER_ADDRESS=127.0.0.1:8801 CONTROLLER_ADDR=127.0.0.1:8080 cargo run

Controller (HTTP, JSON):
- `POST /incidents` `{"incident_number":"1001","address":"12 Harbor Street"}` – report an incident (repeats are idempotent)
- `GET /incidents/<number>` – location used, provider, crew offers, dispatched crews, status, flow_status
- `GET /health`

## Assumptions
- If fewer than two stations can answer (others failed after retries), the crews that did answer are dispatched; with none, the incident fails.
- Provider/station/dispatch retry budgets are bounded (3-4 attempts for lookups/crew requests, 12 for dispatch);
  a dispatch that cannot be confirmed is recorded as `dispatch-unconfirmed`.
- No Flow timeout was specified, so none is set.
