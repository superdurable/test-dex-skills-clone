# Prescription refill reminders

Each fill starts one Dex Flow. It parses the pharmacy's local date and time, then uses a durable Dex Timer for each reminder. An unreadable time is recorded in the Flow and makes the first reminder due immediately.

The reminder loop and the refill and STOP actions share a Dex lock at the point where the gateway call starts. A stop action can wait briefly for an already running, bounded SMS attempt. It records the first reason and wakes the Flow so it can close. The gateway reference is stable for each fill and reminder number, including when a Worker repeats an attempt. The Flow retains a running count and the next due time in Attributes.

## Install and run

Use Python 3.11 or newer and a running Dex Server. Set `DEX_SERVER_ADDRESS` to its gRPC address if it differs from the default, `127.0.0.1:8801`. Set `DEX_TEST_SERVICES_URL` to the supplied SMS base URL in the Worker's environment.

```sh
python -m pip install .
pharmacy-reminders worker
```

Once the Worker reports ready, use the controller from a second terminal.

```sh
pharmacy-reminders fill fill-123 '+12025550123' '2026-12-01 09:00 Europe/Berlin'
pharmacy-reminders state fill-123
pharmacy-reminders refill fill-123
pharmacy-reminders stop fill-123
```

Each command returns JSON. The fill command returns the Dex Flow and run IDs. The state command returns the unreadable-time flag, the next scheduled UTC time, the number of reminders sent, and the end reason when applicable. The first committed refill or STOP determines the reason returned by both actions.

## Scheduling and delivery assumptions

- Use one unique fill ID for each dispensing event and the same fill ID and input when retrying its start. If a refill begins a new reminder schedule, start it with a new fill ID. Dex serves ended records for the Server's configured retention period.
- Use an IANA time zone. If a clock change makes a local time occur twice, use the earlier occurrence. A nonexistent local time is unreadable. A readable time in the past is due immediately. Subsequent reminders are due 72 hours after the previous send is counted.
- The supplied service defines HTTP 504 as a timeout after the send was applied, so it counts once. Other unconfirmed outcomes retry using the same reference after a durable delay. If reminders end while a send is unconfirmed, state exposes `delivery_confirmation_pending`. The gateway contract supplies no separate status lookup.
