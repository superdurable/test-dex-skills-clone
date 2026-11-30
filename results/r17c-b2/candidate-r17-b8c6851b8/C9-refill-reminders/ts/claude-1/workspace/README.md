# Prescription refill reminders (Dex, TypeScript)

Run: `npm install && npm run build && DEX_FLOW_SERVICE_ADDRESS=<dex host:port> DEX_TEST_SERVICES_URL=... PORT=3000 npm start`

Controller (JSON over HTTP):
- `POST /prescriptions` `{prescriptionId, phoneNumber, firstReminder:"2026-12-01 09:00 Europe/Berlin"}` starts the process (idempotent per prescriptionId)
- `POST /prescriptions/:id/refill` and `POST /prescriptions/:id/stop` end the reminders
- `GET /prescriptions/:id` returns status, `endedBy` (refill / patient STOP reply), `remindersSent`, `chosenTimeUnreadable`, next reminder time

Assumptions: nonexistent DST local times move forward, ambiguous ones use the first occurrence; a first time in the past is sent right away; later reminders are due every 72 h from the previous due time (not earlier than now); the first end reason wins; a reminder the gateway rejects permanently or cannot send for 12 h is skipped (counted as `remindersSkippedAfterGatewayFailure`) and the series continues; SMS reference is `<prescriptionId>:reminder:<n>`.
