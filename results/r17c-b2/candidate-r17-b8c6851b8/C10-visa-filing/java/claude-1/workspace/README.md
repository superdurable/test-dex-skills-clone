# Visa application process (Dex, Java)

- `VisaApplicationFlow` – the durable process (Flow ID `visa-<applicationNumber>`, Flow timeout 14 days).
- `VisaController` – minimal HTTP controller (JDK `HttpServer`, no UI).
- `Services` – client for the provided portal/notification services (`DEX_TEST_SERVICES_URL`).

Run: `mvn -q package && DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=8080 mvn -q exec:java`
(needs a Dex server, e.g. `dexcli dev`, and `DEX_TEST_SERVICES_URL`).

| Call | Effect |
| --- | --- |
| `POST /applications` `{applicationNumber, traveler, documents[]}` | start (idempotent per application number) |
| `GET /applications/{n}` | current state (status, check status, case number, slot, revision) |
| `POST /applications/{n}/pickup-slot` `{slot}` | traveler picks a slot (only after approval, once) |
| `GET /applications/{n}/events` | SSE: current state, then every change |

## Design / assumptions
- Submit: reference `visa-<number>` (portal dedups); Dex step retry max 5 attempts, then "submission failed" + staff notice, flow completes.
- Security check: poll one lookup per step via a Timer (5s doubling to 5 min). The 3-day mark is a stored deadline; at it,
  "check overdue" + one staff notice. The case stays live and polling continues (approval/refusal still handled) until the 14-day limit.
- Refused → "refused" and done. Approved → "awaiting pickup slot"; slot RPC takes a lock on the status so only one slot counts.
- 14 days: Flow timeout with handler: withdraw the case (if submitted), notify traveler, status "expired", flow completes.
- Live view: every visible change bumps `status-revision`; the SSE endpoint waits on it (`waitForAttributeMatch`). Late openers get the current state first.
- Notification calls have no dedup key in the service API, so a retried attempt can send a duplicate message.
- `VISA_CHECK_LIMIT_SECONDS` / `VISA_LEGAL_LIMIT_SECONDS` env vars shorten the 3/14-day limits for testing only.
