# Prescription refill reminders (Dex, Rust)

- `src/flow.rs` – `PrescriptionReminderFlow` (one Flow per prescription, ID `rx-<id>`).
- `src/main.rs` – controller: `worker`, `start <id> <phone> "<time text>"`, `refill <id>`, `stop-reply <id>`, `status <id>`.
- Env: `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801), `DEX_TEST_SERVICES_URL` (SMS gateway), `REMINDERS_CACHE_DIR`.
- Run: `dexcli dev`, then `cargo run -- worker`, then the other commands. `dexcli visualize src/flow.rs` is valid.

## Behavior / assumptions
- First time text `YYYY-MM-DD HH:MM[:SS] <IANA zone>`. Unreadable (bad format/zone, DST-gap time) => first reminder immediately,
  cadence anchored at that moment, `chosen_time_unreadable=true` in status. Ambiguous DST time takes the earlier instant.
- Cadence is fixed from the first time (anchor + 3 days × n); reminders are one Timer wait each, so months-long runs stay small.
- Refill/STOP both call `EndReminders` (locked on the `ended-by` attribute; first reason wins and is shown as `ended_by`:
  `refilled` or `patient-replied-stop`). `DecideReminder` takes the same lock, so after the end commits no new reminder is
  approved; one already in `SendReminder` may still arrive. The controller retries lock conflicts with backoff.
- SMS reference `rx-<id>-reminder-<n>` is stable across retries (gateway timeouts retry, gateway drops duplicates).
  If a send still fails for 6 h, it is counted in `reminders_failed` and the next occurrence proceeds.
- `status` shows reminders_sent, reminders_failed, ended_by, unreadable flag, next reminder time.
