# Refill reminders (Dex, Python)

Setup: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`

Run: `dexcli dev`, then in other terminals use
`python -m refill_reminders.controller` with: `worker`, `start ID PHONE "2026-12-01 09:00 Europe/Berlin"`,
`refill ID`, `stop ID`, `state ID`.

- One Flow per prescription (`refill-reminder-<id>`): `refill_reminders/flow.py`.
- SMS gateway stub: `refill_reminders/services.py`. Reference = `<id>-reminder-<n>`, stable across retries.
- State shown to pharmacists: status, reminders_sent, end_reason (REFILLED/STOPPED), schedule_problem, last_send_problem.
