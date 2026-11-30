# Visa application process (Dex, TypeScript)

SDK `@superdurable/dex` 1.45.16. Flow ID = application number.

- `src/visa-application-flow.ts` – the process (Flow, Steps, RPCs, 14-day timeout handler)
- `src/services.ts` – clients for the provided portal/notification services (`DEX_TEST_SERVICES_URL`)
- `src/controller.ts` – minimal controller (Worker + Client + HTTP API)

Run: `npm i && npm run build && DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 PORT=8080 npm start`

API: `POST /applications {applicationNumber, traveler, documents}`; `GET /applications/:n` (state);
`GET /applications/:n/watch?after=<revision>&timeoutMs=` (long-poll); `GET /applications/:n/events` (SSE);
`POST /applications/:n/pickup {slot}`. Programmatic: `VisaController` methods `startApplication`,
`choosePickupSlot`, `getState`, `watch`.

Flow: SubmitApplication (5 attempts, reference `visa-<n>`) → parallel PollSecurityCheck (timer loop, 1s→60s) and
WatchCheckDeadline (3-day Timer `check-overdue-timer`) → AwaitPickupSlot. Flow timeout 14 days (handler policy)
withdraws the case, notifies the traveler, records `expired`.

Assumptions: see handoff notes in the final message.
