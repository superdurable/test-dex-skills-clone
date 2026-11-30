# Ambulance dispatch (Dex, TypeScript)

SDK `@superdurable/dex` 1.45.16 (exact), `dexcli` 1.48.0-dev. FDG analysis needs `typescript@5` (v7 has no JS entry).

- `src/emergency-dispatch-flow.ts` – the process (one Flow per incident, Flow ID `incident-<number>`).
- `src/controller.ts` – minimal controller: `start` (Worker+Client), `reportIncident` (the only user action), `getIncident` (location used, provider, dispatched crews), `waitForOutcome`.
- `src/services.ts` – external services as functions; `createFixedServices()` returns fixed results.
- `npm run typecheck`, `npm run visualize` (valid FDG), `dexcli dev` + `npm run test:integ` (DEX_FLOW_SERVICE_ADDRESS), `npm start`.

Process: StartGeocoding fans out to 3 provider Steps. The first success cancels the other two (their open requests are aborted via the abort signal) and RecordGeocodedLocation keeps only the first location under a lock. A provider failing 3 times is given up on (GiveUpGeocodingProvider); only when all 3 fail does the incident fail. FindNearestStations forks 5 RequestStationCrew branches on a Join; SelectFirstTwoCrews fires at two answers, cancels (withdraws) the rest and goes to DispatchCrews, which dispatches both crews with the stable reference `<flowId>:dispatch:<crewId>` so retries after a timeout never dispatch twice.

Assumptions: provider/station calls time out after 10 min per attempt, 3 attempts; a station that fails all attempts is reported as an answer without a crew (counts toward the two; a single crew is then dispatched, none fails the incident); dispatch retries up to 10 times then the incident fails as `dispatch-failed` for manual handling; no overall Flow timeout; no dispatcher-side Actions beyond reporting.
