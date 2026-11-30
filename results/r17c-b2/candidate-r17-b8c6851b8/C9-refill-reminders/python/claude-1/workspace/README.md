# Pharmacy refill reminders (Dex, Python)

Install: `pip install -e .` (declares dex-python-sdk 1.45.18 and tzdata). Needs `DEX_TEST_SERVICES_URL`
and a Dex server (`DEX_SERVER_ADDRESS`, default 127.0.0.1:8801).

    reminders worker                              # runs the process
    reminders start <rx> <phone> "2026-12-01 09:00 Europe/Berlin"
    reminders refill <rx>      reminders stop <rx>     # refilled / patient replied STOP
    reminders state <rx>       # reminders_sent, ended_by, chosen_time (ok|unreadable), ...

Design: `Schedule` parses the time (unreadable -> first reminder now, `chosen_time=unreadable`).
`Decide` waits for the due time or a stop and, under a lock shared with the stop RPCs, checks the
end reason; `SendReminder` (unlocked) calls the SMS gateway with reference `<flow>:reminder:<n>`, so
retries after timeouts never duplicate. Due times are start + 3 days * n.

Assumptions: Flow ID is `rx-<prescription>`; a past valid time sends immediately; nonexistent DST
local times shift forward; first ending (refill vs STOP) wins and is shown in `ended_by`; a send already
in flight (or its retry) may arrive after the stop; no Flow timeout (runs until ended).
