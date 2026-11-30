# Prescription refill reminders

Each prescription fill owns one Dex Flow. The start Step resolves the chosen local time to UTC and saves whether the text was unreadable. A durable Timer waits for the first reminder and rearms 72 hours after each gateway-confirmed send. The wait also listens for a stop signal.

Refill and SMS STOP share a Dex lock with dispatch. The first action committed under the lock records the permanent reason and wakes the wait. A send holding the lock can finish. Subsequent executions see the stop reason before calling the gateway. Dex tracks the next attempt and a running count in fixed-size Attributes. Each logical reminder has a stable gateway reference derived from the fill and the next sequence number.

## Run

Install with Python 3.11 or newer.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Use a running Dex server and the supplied `DEX_TEST_SERVICES_URL`. The controller defaults to Dex at `127.0.0.1:8801`. Set `DEX_SERVER_ADDRESS` or pass `--address HOST:PORT` before the subcommand to use another address. In one terminal, start the worker and wait for its readiness line.

```sh
.venv/bin/python controller.py worker
```

In a second terminal, run the controller against the same Dex address. Use the upstream ID of the fill as `fill_id`. If the pharmacy reuses prescription numbers across fills, use a distinct fill ID for each lifecycle.

```sh
.venv/bin/python controller.py start fill-123 +12025550123 '2026-12-01 09:00 Europe/Berlin'
.venv/bin/python controller.py status fill-123
.venv/bin/python controller.py refill fill-123
```

The inbound SMS handler should map a STOP reply to its fill and run the following command. Refill and STOP both return the committed state, including the winning reason if both arrive.

```sh
.venv/bin/python controller.py stop fill-123
```

## Behavior and operating assumptions

- The accepted time format is `YYYY-MM-DD HH:MM IANA/Zone`. Ambiguous and nonexistent local times during clock changes count as unreadable. A readable past time is due immediately. Each subsequent reminder is due 72 elapsed hours after the prior send is confirmed.
- The first committed refill or STOP wins for that fill. If a send is already in progress, the controller retries the stop while that dispatch holds the lock. Stopped fills have zero active Steps. Dex retains their Attributes and reserves their Flow IDs so a repeated start cannot restart reminders.
- The gateway contract defines HTTP 504 as confirmation that the send was applied. Other unconfirmed sends retry on a durable 30-second timer with the same reference. The counter advances once per confirmed reminder. If the fill stops while a delivery is unconfirmed, `delivery_uncertain` stays true because the gateway exposes no delivery lookup in its contract.
- The controller operates an already identified fill. The caller supplies the correct fill ID and resolves incoming SMS replies to that ID.

Validate the Flow definition with:

```sh
dexcli visualize reminder_flow.py --json --out - --python .venv/bin/python
```
