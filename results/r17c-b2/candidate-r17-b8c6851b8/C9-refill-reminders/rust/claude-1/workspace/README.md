# Prescription refill reminders (Dex, Rust)

- `src/flow.rs` – `PrescriptionReminderFlow` (one Flow per prescription, Flow ID `prescription-<id>`).
- `src/service.rs` – Worker plus minimal HTTP controller.

Run: `DEX_SERVER_ADDRESS=<dex host:port> PORT=8080 DEX_TEST_SERVICES_URL=<sms base url> cargo run`

Controller:
- `POST /prescriptions` `{"prescription_id","phone_number","first_reminder":"2026-12-01 09:00 Europe/Berlin","message_text"?}`
- `POST /prescriptions/<id>/refill`, `POST /prescriptions/<id>/stop` (patient replied STOP)
- `GET /prescriptions/<id>` → reminders_sent, ended, ended_by (refilled|stopped), chosen_time_unreadable, next reminder, etc.

Assumptions: every 3 days = 3 local calendar days in the chosen zone (same wall-clock time across DST); a first time already
in the past sends immediately, then every 3 days; the first ending (refill/STOP) wins and is the one shown; a reminder
whose sending fails for 2h is counted in `reminders_failed` and the schedule continues; the SMS reference is `<flow id>-reminder-<n>`.
