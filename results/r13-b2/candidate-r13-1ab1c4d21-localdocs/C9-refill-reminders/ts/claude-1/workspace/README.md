# Prescription refill reminders (Dex, TypeScript)

- `src/flow.ts` – `PrescriptionReminderFlow` (one run per prescription, Flow ID `prescription-<id>`).
- `src/controller.ts`, `src/main.ts` – minimal HTTP controller: `POST /prescriptions`, `POST /prescriptions/:id/refill`, `POST /prescriptions/:id/stop`, `GET /prescriptions/:id`.
- Run: `DEX_FLOW_SERVICE_ADDRESS=<dex addr> DEX_TEST_SERVICES_URL=... npm start`; tests: `npm test`.

Assumptions: phone number and optional message text come with the prescription; every-3-days is 72 h anchored to the first reminder time (not to send time); a nonexistent local time (DST gap) moves forward, a repeated one uses the earlier instant; a reminder whose sending keeps failing for 6 h is skipped and counted (`remindersSkipped`); a retry of a send after STOP can still arrive (same as "already being sent"). Unreadable time → `chosenTimeUnreadable: true`, first reminder immediately.
