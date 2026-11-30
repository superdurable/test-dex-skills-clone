# Prescription refill reminders

Each prescription fill starts one Dex Flow. Dex stores the first scheduled time,
whether the pharmacy's text was unreadable, the next scheduled time, the count
of gateway-confirmed reminders, and the first stop reason. There is no overall
Flow timeout or growing delivery list.

The first Step interprets the pharmacy's local date, time and IANA time zone.
The reminder Step waits on a Dex Timer or a stop signal. Its Execute snapshot
admits a send only if a stop has yet to commit. A refill or SMS STOP records the
reason and wakes the wait in one Dex commit. A send admitted before that commit
can finish and update the count. Retries of that send use the same gateway
reference, derived from the fill ID and reminder number.

## Run the Worker and controller

Use Python 3.11 or newer and point the Worker and controller at the same Dex
server. Set `DEX_TEST_SERVICES_URL` to the base URL provided in
[SERVICES.md](SERVICES.md). Start the Worker after the server is ready.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
export DEX_SERVER_ADDRESS=127.0.0.1:8801
.venv/bin/python controller.py worker
```

With the Worker running, use another shell with the same Dex server address.
The controller prints JSON. Refill and STOP both return the recorded reason,
including when the other action ended reminders first.

```sh
.venv/bin/python controller.py start fill-123 +12025550123 '2026-12-01 09:00 Europe/Berlin'
.venv/bin/python controller.py status fill-123
.venv/bin/python controller.py refill fill-123
.venv/bin/python controller.py stop fill-123
```

`status` reads committed Dex Attributes without a Worker. A null
`unreadable_first_time` means the scheduling Step is still pending. A populated
`stop_reason` means further reminders are disabled. The count can still increase
by one if a send was underway when the action committed.

## Assumptions

- Each fill has a permanently unique ID. A refill ends the old fill's reminders.
  A new reminder schedule begins with a new fill ID. Dex rejects conflicting
  starts while it retains the original run. Closed state remains readable for
  the Dex server's configured retention period.
- A past time is due immediately. An ambiguous clock time uses its earlier
  occurrence. A nonexistent clock time, unknown zone, or malformed entry is
  marked unreadable and due immediately.
- Subsequent reminders are due 72 elapsed hours after the previous one is
  confirmed by the gateway. An identical-reference receipt confirms one
  reminder, including when the first gateway response timed out.
- Dex orders a stop against the dispatch of the send Step's first attempt.
  An attempt dispatched first may finish or retry with its original gateway
  reference. A stop committed first prevents the send even when the Timer
  already fired.
