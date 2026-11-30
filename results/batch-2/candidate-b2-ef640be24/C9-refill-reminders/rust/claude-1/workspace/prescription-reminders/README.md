# Prescription refill reminders (Dex, Rust)

`PrescriptionReminderFlow` (src/reminders/flow.rs): one durable Flow per prescription.
Dex SDK `dex-sdk =1.45.8`, `dexcli` v1.48.0.

- First reminder at the entered local time (`YYYY-MM-DD HH:MM Zone`), then every 3 days.
  A repeated clock time uses the first occurrence. A time that does not exist or cannot be read
  sends the first reminder now and records `FirstReminderTime::Unreadable { entered, reason }`.
- `EndReminders` RPC (refill or STOP): the first reason is stored in `end-reason` and kept.
  Sends and this RPC share a lock on that attribute, so no send starts after an accepted end.
  If a send is in progress the RPC returns a lock conflict, which the controller retries.
- SMS reference = `<flow id>-reminder-<n>`, `n` from the committed sent count, so every retry
  and recovery reuses it. Sending retries with backoff for up to 6 h; then the failure is
  recorded (`send_failures`, `last_failure`) and the same reminder is tried at the next 3-day mark.
- State is a counter (`reminders_sent`), not a list, so months of reminders stay small.
- The SMS gateway is a stub (src/gateway.rs). `src/controller.rs` starts, ends and reads.

## Run
    dexcli dev                       # Dex Server on 127.0.0.1:8801, Web on :8806
    cargo test                       # unit tests + integration test against that server
    cargo run                        # small demo
    dexcli visualize src/reminders/flow.rs --language rust --json --out -
