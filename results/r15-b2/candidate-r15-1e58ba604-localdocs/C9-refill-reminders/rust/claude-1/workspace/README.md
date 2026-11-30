# Prescription refill reminders (Dex, Rust)

Run: start a Dex server (`dexcli dev`), set `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801) and
`DEX_TEST_SERVICES_URL`, then:

    cargo run -- worker                                   # long-lived Worker
    cargo run -- start <rx> <phone> 2026-12-01 09:00 Europe/Berlin
    cargo run -- refill <rx>      # patient refilled
    cargo run -- stop <rx>        # patient replied STOP
    cargo run -- status <rx>      # JSON: sent count, ended_by, unreadable-time flag, ...

Design: one Flow per prescription (Flow ID `rx-<id>`). Steps: ScheduleFirstReminder -> AwaitReminderTime
(Timer raced with an end signal; decision under the `ended-by` lock shared with the EndReminders RPC)
-> SendReminder (no lock; checks the latest committed `ended-by` before every attempt; gateway
reference = flow:run:reminder-N so retries/timeouts never duplicate) -> back to Await (+3 days).
Assumptions: ambiguous local times use the earlier instant; nonexistent (DST gap) times shift forward;
anything else unparsable sends immediately and flags `first_time_unreadable`; if both refill and STOP
arrive, the first recorded wins; a reminder whose sending keeps failing for 1h is skipped, counted in
`reminders_failed`, and the schedule continues; next reminders keep the original 3-day grid.
