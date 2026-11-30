# Prescription refill reminders

One Dex Flow owns each prescription fill. Setup stores the first due time and
records unreadable input. A durable Timer races a stop notification. The send
Step checks the committed stop state before submitting one SMS. Each logical
reminder has a stable reference derived from the fill ID and reminder number.
A committed gateway outcome advances the count and schedules the next Timer.
An unconfirmed outcome branches to a durable retry wait so the next attempt
sees any stop that committed in the meantime.

Refill and STOP share a short locked RPC. The first committed reason wins and
wakes any Timer. An in-flight send can record its outcome before the Flow
ends its reminder path. Dex keeps the stopped fill record with zero active
Steps so a replay cannot restart reminders after closed-run retention expires.
The controller reads the persisted state directly from Dex.

## Run locally

Use Node.js 22 or 24 and a running Dex Server. The controller binds to loopback.
Set `DEX_TEST_SERVICES_URL` to the provided gateway base URL as described in
[SERVICES.md](SERVICES.md).

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

## Controller

Every fill has its own permanent ID, supplied by the caller. IDs can contain
letters, digits, underscores, and hyphens.

| HTTP request | Result |
| --- | --- |
| `POST /prescriptions/:fillId` | Start a fill with `phoneNumber` and `firstReminder`. Returns the Dex Flow ID and run ID. Repeating the same input is safe. Changing it under the same fill ID returns a conflict. |
| `GET /prescriptions/:fillId` | Read status, stop reason, time parsing result, reminder count, and timestamps. Dates are in UTC. |
| `POST /prescriptions/:fillId/refill` | Record a refill and stop reminders. |
| `POST /prescriptions/:fillId/stop` | Record a patient's STOP reply and stop reminders. |

```sh
curl -X POST http://127.0.0.1:3000/prescriptions/fill-123 \
  -H 'content-type: application/json' \
  -d '{"phoneNumber":"+15550101001","firstReminder":"2026-12-01 09:00 Europe/Berlin"}'
curl http://127.0.0.1:3000/prescriptions/fill-123
curl -X POST http://127.0.0.1:3000/prescriptions/fill-123/refill
```

### Scheduling and delivery assumptions

- The first time uses `YYYY-MM-DD HH:mm IANA-zone`. Invalid times and ambiguous
  or nonexistent local times during daylight saving changes send immediately
  and report `timeStatus: "unreadable"`. A valid time in the past is due
  immediately and reports `"scheduled"`.
- Three days means 72 elapsed hours from the last recorded gateway acceptance.
  The Flow has no expiration timer. Dex schedules timers at whole-second
  resolution.
- A send is in flight once Dex starts its send attempt. Every attempt
  initiates at most one gateway call and checks stop state before doing so.
  The stop response confirms the durable stop reason. A later state read can
  include the acceptance of an in-flight reminder.
- `remindersSent` counts gateway acceptances, including the documented
  timeout-after-send response. The same reference is reused if Dex loses the
  result or the request ends without an answer. If a fill stops with an
  unresolved result, `deliveryUncertain` flags a possible last acceptance
  whose result the gateway could not confirm.
