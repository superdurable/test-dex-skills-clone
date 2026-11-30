# Prescription reminders

Python 3.12, `dex-python-sdk` 1.45.17, and `dexcli` 1.48.0. One Dex Flow owns each prescription's status, count, and invalid-time flag. The SMS function is deliberately a fixed-result placeholder; no real SMS is sent. There is no UI or external service integration.

## Run locally

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
PATH="$PWD/.venv/bin:$PATH" dexcli visualize reminder_flow.py --schema-version 2.0 --json --out definitions/prescription-reminders
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

Use the server address printed by `dexcli dev` (the default is shown below) in two more terminals:

```sh
.venv/bin/python controller.py --server 127.0.0.1:8801 worker
.venv/bin/python controller.py --server 127.0.0.1:8801 start rx-123 +15555550100 '2026-12-01 09:00 Europe/Berlin' fill-event-123
.venv/bin/python controller.py --server 127.0.0.1:8801 state rx-123
.venv/bin/python controller.py --server 127.0.0.1:8801 refill rx-123
# Alternatively: .venv/bin/python controller.py --server 127.0.0.1:8801 stop rx-123
```

The Flow ID is a unique prescription-fill identity, not a reusable patient ID. Retry a start using the same complete request ID and identical input. Reuse of an ID for another fill is disallowed. The first accepted termination reason wins. Repeating either action after closure returns the recorded reason. `state` reads retained Attributes.

## Decisions and limitations

- Input is `YYYY-MM-DD HH:MM IANA/Zone`. Unknown zones, malformed text, nonexistent times, and ambiguous daylight-saving times are treated as unreadable and scheduled immediately. A valid time in the past is also scheduled immediately, but is not marked unreadable. A wait after each send is three elapsed 24-hour days, not a calendar-local recurrence.
- **Timing is approximate:** the released Python SDK exposes a relative durable Timer, not an absolute deadline. The initial delay is calculated from the durable Flow start time and starts when the waiting Step is registered. Worker or server delays before registration therefore make the first reminder late; scheduling latency also adds to later intervals. This implementation cannot promise the exact chosen instant or exactly 72 hours between sends.
- The stop RPC and send Step share a Dex Attribute lock. Once the stop is committed, a later send Step checks the stored status and does not call the gateway. If a send is already running, the RPC waits/retries until it finishes. This orders *accepted* stops and sends, but cannot prevent a message already in flight from being delivered after the patient actually refills or sends STOP. An absolute real-world guarantee needs a gateway that atomically checks a shared suppression state at delivery, or an equivalent coordinated provider contract.
- The placeholder returns success. A real gateway implementation must use the supplied stable reference as its idempotency key and enforce a bounded call timeout. Retrying the same Step reuses the same count-derived reference. Exactly-once delivery depends on the gateway retaining deduplication keys for the full retry horizon. The counter records successful gateway acknowledgements, not delivery receipts. An unknown send outcome followed by a stop can leave the count lower than the number the gateway accepted; a real integration needs a query-by-reference reconciliation contract to resolve that case without sending after a stop.
- Flow and Step definitions are stable names for open runs. No credentials, authorization boundary, inbound SMS integration, or real gateway are provided. Protect the controller and Worker with an authenticated service boundary before production.

## Verification

The FDG 2.0 renderer reports a valid graph. With a local `dexcli dev` server and the real Worker, `verify-1` with invalid text sent one placeholder reminder, recorded `chosen_time_unreadable=true`, and retained `stop` and count 1. `verify-2` with a future Berlin time recorded `refilled` and count 0; a later STOP retained `refilled`. Timer skipping, gateway timeout/retry, Worker replacement, and concurrent send/termination have not been verified end to end.
