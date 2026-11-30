# Prescription refill reminders (Dex, Python)

Files in `refill/`: `flow.py` (the process), `services.py` (SMS stub), `app.py` (Worker + controller CLI), `tests_e2e.py`.

Run: `pip install -r requirements.txt`; `dexcli dev`; in `refill/`: `python app.py worker`, then
`python app.py start RX-1 +15550100 "2026-12-01 09:00 Europe/Berlin"`, `... refill RX-1`, `... stop RX-1`, `... state RX-1`.
Check: `python tests_e2e.py` (needs `dexcli dev` running); `dexcli visualize refill/flow.py --schema-version 2.0` is valid.

## Design
One Flow per prescription (`prescription-reminder-<id>`; start uses a stable request ID, so a retried start is harmless).
`PlanFirstReminder` parses the text -> `AwaitReminder` races a durable Timer against refill/STOP Channels ->
`SendReminder` sends, counts, and re-arms 3 days later. Refill/STOP RPCs record status + reason (`REFILLED` /
`PATIENT_REPLIED_STOP`, first one wins) under a lock that `SendReminder` also takes, so no send starts after an end is recorded.
SMS reference = `<flow id>-reminder-<n>`, identical across retries, so a timeout-after-send retry is deduplicated by the gateway.
Count = `reminders-sent` Attribute (a counter, not a list, so months of reminders stay bounded).
Unreadable time -> `first-reminder-time-unreadable=true`, first reminder immediately, no failure.

## Assumptions
- Accepted format: `YYYY-MM-DD HH:MM <IANA zone>`. Anything else (bad date, unknown zone) is unreadable.
- A local time skipped by a DST change is unreadable; a repeated one uses its first occurrence.
- A readable time already in the past sends immediately (not flagged).
- The 3-day interval counts from when the previous send finished (small drift), not from the planned time.
- If a send fails after 5 attempts / 10 min, it is counted in `failed-reminders`, skipped, and the 3-day schedule continues.
- A STOP/refill arriving while a send is in flight waits for that send to finish; that reminder was already due.
- Authorization of who may call refill/STOP is not implemented (controller is trusted).
