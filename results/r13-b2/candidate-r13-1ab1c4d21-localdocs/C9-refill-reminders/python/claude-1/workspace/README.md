# Refill reminders (Dex, Python)
Setup: `python3 -m venv .venv && .venv/bin/pip install dex-python-sdk tzdata`.
Run: `dexcli dev` (set `DEX_SERVER_ADDRESS`, default 127.0.0.1:8801), then `python -m refill.controller worker`
and the controller commands (see `refill/controller.py`): start / refill / stop / status.
Needs `DEX_TEST_SERVICES_URL`.

Assumptions: Flow ID = prescription ID; "every 3 days" = 72 h from the first reminder (fixed schedule, no catch-up burst);
a readable time already in the past, or unreadable text, sends immediately; the first ending (refill or STOP) wins;
ended runs complete and stay readable for Dex's closed-run retention (7 days by default);
`unconfirmed_reminder_index` flags a reminder whose gateway call timed out and was not yet re-confirmed
(it is retried with the same reference, but not after a stop), so `reminders_sent` counts confirmed sends only.
