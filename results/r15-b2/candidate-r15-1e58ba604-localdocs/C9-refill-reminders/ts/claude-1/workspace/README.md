# Prescription refill reminders (Dex, TypeScript)

- `src/flow.ts` – `PrescriptionReminderFlow` (Flow ID = prescription ID): ScheduleFirstReminder → AwaitReminder → SendReminder → AwaitReminder …
- `src/controller.ts` – minimal controller: `start`, `refill`, `stopReply`, `state` (+ tiny HTTP server: `POST /prescriptions`, `POST /prescriptions/:id/refill`, `POST /prescriptions/:id/stop`, `GET /prescriptions/:id`).
- `src/localtime.ts` – parses "YYYY-MM-DD HH:mm[:ss] Zone"; `src/sms.ts` – gateway client.

Run: start a Dex server (`dexcli dev`), then
`DEX_FLOW_SERVICE_ADDRESS=host:port DEX_TEST_SERVICES_URL=... PORT=3000 npm start`. Tests: `npm test` (needs the same env).

Assumptions
- Time text: `YYYY-MM-DD HH:mm` (optional `:ss`) + IANA zone. Anything else (bad date, unknown zone) is "unreadable": first reminder immediately, `chosenTimeUnreadable: true`. DST gap → shifted forward; overlap → earlier instant. A readable time in the past sends immediately.
- Cadence is fixed at first + n×3 days; slots missed during an outage are skipped rather than sent in a burst.
- Ending: refill or STOP, first one wins and is recorded (`endedBy`: `refilled` | `stop-reply`); later ones don't overwrite. The end RPC and the send decision share a lock; the send step also re-reads the latest state, so only an SMS already in flight can still arrive.
- SMS reference = `rx-<prescriptionId>-reminder-<n>`; gateway timeouts are retried with the same reference. `remindersSent` counts reminders accepted by the gateway.
- Phone number is stored in Flow state; no Flow timeout (runs until refill/STOP). Waits longer than 7 days are split into hops.
