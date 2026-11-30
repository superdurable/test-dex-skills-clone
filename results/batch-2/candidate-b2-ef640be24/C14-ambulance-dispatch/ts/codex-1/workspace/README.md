# Ambulance dispatch simulation

One Dex Flow owns one incident. Starting it is the only dispatcher action; the rest is automatic. Three parallel geocoders race; the first success cancels its siblings. A provider's three exhausted attempts end only that branch. The location and provider are recorded, then five distinct nearest stations are queried in parallel. A two-result Join selects the first two and cancels the remaining request Steps. Both selected crews are dispatched in parallel; a separate Join records both confirmed results. Late station results cannot enter the selected round after cancellation. The incident, location, provider, final crews and status are Dex Attributes, readable even after the Flow closes. No UI or real services are included.

The start identity is a SHA-256 hash of the incident number; retries use the same request ID and disallow reuse. The dispatch reference combines the Flow ID and station ID, so all retries for the same incident and station use the same key. A real dispatch service must retain and enforce that key; the fixed function has no external side effect. Incident numbers must uniquely identify immutable requests: reusing a number with a different address attaches to the original run. The fixed station directory returns the prescribed five stations; a real implementation must calculate nearest stations from the supplied location.

The service adapters in `src/services.ts` must propagate abort to the remote operation, including withdrawal at the station, and implement any remote cancellation acknowledgement needed by that system. Dex cancellation signals alone cannot guarantee that an external system has withdrawn a request. Provider calls and dispatch attempts have bounded timeouts; retries are bounded. If all three providers exhaust retries, their branches end and the Flow can finish with status `locating` and no location; this is an unresolved failure, not a dispatch. If a dispatch exhausts retries, the Flow fails and a dispatch may have happened despite a timeout; recover using the same reference. The `dispatched` list is recorded after both calls confirm, so an incomplete dispatch requires examining the run and reconciling the service by reference. Real-time cancellation, retries and uncertain outcomes are not demonstrated by the immediate fixed functions.

## Run locally

Use Node 22 or 24 (the SDK's supported versions), then:

```sh
npm ci
npm run build
npm run visualize
dexcli dev --flow-rendering-dir definitions
```

In another terminal, set `DEX_SERVER_ADDRESS` to the Server address printed by `dexcli dev`, then run `npm start -- INCIDENT-123 123 Main Street`. The command starts a Worker, starts the incident, waits for closure, and reads its retained Attributes. `startIncident` and `readIncident` in `src/controller.ts` are the minimal controller functions. The controller does not require a running HTTP service. `DEX_BLOB_CACHE` optionally selects its local cache directory.

The generated FDG is in `definitions/incident.json`; `npm run visualize` regenerates it. Run the Worker against the same Dex Server when viewing a live run in Dex Web. The fixed providers perform no network calls and need no credentials or Connectors.
