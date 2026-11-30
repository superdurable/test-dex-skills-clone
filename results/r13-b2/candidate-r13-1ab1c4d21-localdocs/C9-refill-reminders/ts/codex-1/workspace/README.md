# Prescription refill reminders

Each prescription fill starts one Dex Flow. Its input is a unique fill identifier, the SMS number, and the partner's local date and time string. A refill or STOP is a terminal event for that fill. The first accepted event wins. A later fill uses its own identifier.

The initialization Step parses the selected time and stores the outcome. A recurring Step waits for a Dex timer or a stop signal and then checks for a committed stop before sending. The send and stop RPC take the same Dex lock, so the stop can commit between sends and prevents future sends. The controller retries lock conflicts while an attempt is in flight. The Flow stores the next deadline, the first-time parse outcome, the stop reason, and the number of gateway-confirmed sends. The timer and confirmed count advance together. The Flow has no time limit.

The gateway reference is derived from the Flow ID and reminder ordinal. A retry uses the same reference, including when Dex loses a send result. The gateway's documented HTTP 504 means it has already applied the send. Other delivery errors rearm a retry timer without advancing the count. The gateway call runs inside the recurring Step's Execute method.

## Run locally

Use Node.js 22 or 24 and a compatible `dexcli`. Install the pinned packages and build the application.

```sh
npm ci
npm run build
npm run visualize
```

Use a Dex server you are authorized to run against, or start an isolated server in a separate terminal. Choose free ports and a state directory dedicated to this server.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.local/dex-state" \
  --flow-rendering-dir "$PWD/.local/flows" --connectors-mcp=false --open=false
```

Set `DEX_TEST_SERVICES_URL` to the provided service base URL described in [SERVICES.md](SERVICES.md). Start the app using the address printed by Dex. The controller binds to loopback.

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=3000 npm start
```

## Controller

| Method and path | Result |
| --- | --- |
| `POST /prescriptions/{fillId}` | Accept a fill with a JSON body containing `phoneNumber` and `firstReminderAt`. Returns 202 with the Flow and run IDs. The same fill and body return the same run. A different body for that fill ID returns 409. |
| `POST /prescriptions/{fillId}/refill` | End reminders because the prescription was refilled. |
| `POST /prescriptions/{fillId}/stop` | End reminders because the patient replied STOP. The caller supplies the matching fill ID. |
| `GET /prescriptions/{fillId}` | Read the status, stop reason, parse outcome, next attempt time in UTC, and confirmed send count. |

```sh
curl -fsS -X POST http://127.0.0.1:3000/prescriptions/fill-123 \
  -H 'Content-Type: application/json' \
  -d '{"phoneNumber":"+12025550123","firstReminderAt":"2026-12-01 09:00 Europe/Berlin"}'
curl -fsS http://127.0.0.1:3000/prescriptions/fill-123
curl -fsS -X POST http://127.0.0.1:3000/prescriptions/fill-123/stop
```

The event endpoints accept no body. A successful response includes the winning `endedBy` value, either `refilled` or `stop`. Repeated or competing events return the original reason. A 503 means the controller could not confirm the request. Resubmit the same request. Use identifiers unique across all fills sharing the gateway.

## Scheduling and delivery assumptions

- The first time uses `YYYY-MM-DD HH:mm IANA/Zone`. Invalid dates, unknown zones, and ambiguous or nonexistent local times during daylight-saving transitions are treated as unreadable. A valid elapsed time also sends as soon as possible and retains its readable status.
- Each subsequent reminder is due 72 hours after the previous gateway confirmation, including across daylight-saving changes. After downtime, the Flow sends the pending reminder and resumes the 72-hour interval.
- The stop response acknowledges a durable stop. An SMS attempt holding the lock finishes or times out before the stop commits. Dex may replay that same SMS reference if its result was lost. Once the stop commits, the Flow starts no further gateway calls. This lock intentionally produces the graph analyzer's external-call warning.
- `remindersSent` counts gateway confirmations, including the documented timeout-after-send response. It does not represent handset delivery receipts. If a transport failure leaves delivery unknown, `deliveryUnconfirmed` is set and the same reference is retried after one minute while the fill is active. If the fill ends with an unconfirmed delivery, the gateway contract provides no read endpoint to resolve it without risking a new send.
- Terminal state is readable while Dex retains the run. Set the Dex server's closed-run retention to match the pharmacy's record retention needs.
