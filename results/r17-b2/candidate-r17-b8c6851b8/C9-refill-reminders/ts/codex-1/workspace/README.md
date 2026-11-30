# Prescription refill reminders

One Dex Flow owns each fill. It parses the requested local time, waits on a durable Timer or a stop signal, and sends through the SMS gateway. The stop RPC records the first ending reason and wakes a sleeping Flow. The send and stop handlers acquire the same per-Flow lock before acting. A send holds it for one bounded attempt. Retry waits release the lock, and the next attempt rechecks the stop reason.

Dex stores the time interpretation, next due time, count, and ending reason. The gateway reference is derived from the fill identity and reminder number. Replaying a send uses the same reference. The documented HTTP 504 means the gateway already applied the send, so it counts once. For a transport error with an unknown result, the Flow retries the same reference while active. If a stop wins before confirmation, the state flags the uncertain delivery. 

## Install and run

Use Node.js 22 or 24. The project pins the released `@superdurable/dex` SDK and its other dependencies.

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

Set `DEX_TEST_SERVICES_URL` to the provided service URL before starting. Point `DEX_SERVER_ADDRESS` at the Dex Server you intend to use. The controller listens on loopback. `DEX_BLOB_CACHE_DIR` defaults to `.dex/cache` and must be unique per running Worker process. `npm run check` also validates the Flow Definition Graph with `dexcli` on the PATH.

## Controller

The controller assumes a trusted caller supplies a globally unique fill ID for each dispensing event and correlates inbound replies to that fill. IDs can contain up to 100 letters, digits, periods, underscores, or hyphens and must start with a letter or digit.

| Method and path | Body | Result |
| --- | --- | --- |
| `PUT /fills/{fillId}` | `{"phoneNumber":"+15550100100","firstReminder":"2026-12-01 09:00 Europe/Berlin"}` | `202` with `fillId`, `flowId`, and `runId`. Repeating identical input returns the same run while Dex retains it. A different payload for that ID returns `409`. |
| `POST /fills/{fillId}/refill` | Empty | `200` with the recorded `endReason`. |
| `POST /fills/{fillId}/reply` | `{"text":"STOP"}` | `200` with the recorded `endReason`. STOP accepts mixed case and surrounding whitespace. |
| `GET /fills/{fillId}` | Empty | `200` with the status, end reason, schedule status, next reminder in UTC, confirmed send count, and delivery uncertainty flag. |

The first committed ending action wins even when actions arrive together. The two reasons are `refilled` and `stop_reply`. A stop request can wait for the current SMS attempt to release its lock. Once the stop commits, the next attempt sees the recorded reason and closes without sending. If a request returns `503`, the caller can retry the same operation.

## Scheduling and retention

The first reminder expects `YYYY-MM-DD HH:mm IANA-time-zone`. Invalid dates, unknown zones, and ambiguous or nonexistent clock times during daylight-saving changes take the immediate-send path. A valid time in the past is already due. Each subsequent reminder is due 72 elapsed hours after the previous send is confirmed, including the gateway's documented timeout-after-apply response. Dex timers can dispatch late after downtime. The Flow sends the due reminder when it resumes and schedules the next interval from there.

There is no application timeout on active fills. Ended fills remain readable for the Dex Server's configured closed-run retention period, commonly seven days in local development. Use a retention period that covers the pharmacy's lookup and start-replay window. Fill IDs identify one dispensing event and must never be reassigned.
