# Prescription refill reminders (Dex, Rust)

- `src/reminders/flow.rs` – `PrescriptionReminderFlow` (one Flow per prescription, ID `rx-reminder-<id>`), Steps, RPCs, FDG directives.
- `src/reminders/schedule.rs` – pure parsing of `YYYY-MM-DD HH:MM <IANA zone>`.
- `src/reminders/sms.rs` – SMS gateway stub (fixed "accepted").
- `src/reminders/controller.rs` + `src/main.rs` – controller and CLI.

Run (use the Server address `dexcli dev` prints):

    export DEX_SERVER_ADDRESS=127.0.0.1:8803
    cargo run -- serve                                   # Worker
    cargo run -- start rx1 +4915100000 "2026-12-01 09:00 Europe/Berlin"
    cargo run -- refill rx1      # or: stop rx1
    cargo run -- status rx1

Check the graph: `dexcli visualize src/reminders/flow.rs --language rust --schema-version 2.0 --lint app`.

## Behavior and assumptions
- Reminders repeat every 3 days after each send (Timer re-armed after the send commits).
- Ending: `refill` and `stop` RPCs set `end-reason` (REFILLED / PATIENT_STOP) once, first one wins, and wake the waiting Step. The send Step holds the same Attribute lock and re-checks `end-reason`, so no reminder starts after an accepted ending. A reminder already being sent when the ending arrives makes the RPC retry briefly, so that one counts as sent before the ending.
- Unreadable time (bad format, unknown zone, nonexistent DST-gap time, or more than a year ahead): first reminder goes immediately, `first-time-unreadable=true` plus a note are shown. A time in the past is due immediately but not "unreadable". An ambiguous DST-overlap time uses its first occurrence.
- Duplicates: gateway reference is `<flow-id>-reminder-<n>`, fixed per slot, so Step retries after a gateway timeout cannot double-send.
- If the gateway fails for all 5 attempts, the slot is counted in `reminders-failed` and the 3-day cycle continues (that slot is not retried later).
- Counts are two Attributes (`reminders-sent`, `reminders-failed`), so months of reminders stay bounded. No Flow timeout is set.
- Rust has no Action API in FDG, so pharmacist actions are via the controller only. Real gateway, auth and phone validation are out of scope (stub).
