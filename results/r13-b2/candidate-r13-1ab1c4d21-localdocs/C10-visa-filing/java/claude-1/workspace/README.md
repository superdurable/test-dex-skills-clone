# Visa applications on Dex (Java)

- `VisaApplicationFlow` – the process (Flow `visa-<applicationNumber>`): submit (5 tries, stable portal
  reference = Flow ID) → security-check polling → pickup slot; 14-day Flow timeout handler = "expired".
- `VisaController` – minimal HTTP controller + Worker (`DEX_SERVER_ADDRESS` default `127.0.0.1:8801`, `PORT` default 8080,
  `DEX_TEST_SERVICES_URL` required).
- `Services` – HTTP client for the provided portal/notification services.

Run: `mvn -q compile exec:java` (SDK `io.superdurable:dex-sdk:1.45.2`).

| Action | Call |
| --- | --- |
| Start (idempotent) | `POST /applications {"applicationNumber","traveler","documents":[]}` |
| Read state | `GET /applications/{n}` |
| Live updates | `GET /applications/{n}/events` (SSE) or `GET /applications/{n}/watch?after=<revision>` (long poll) |
| Choose pickup slot | `POST /applications/{n}/pickup-slot {"slot":"..."}` (only after approval; once) |

Stages: submitting, security check in progress, approved awaiting pickup slot, completed, refused,
submission failed, check overdue, expired.

Assumptions: "check overdue" and "submission failed" and "refused" end the application (case not withdrawn);
check polled with growing pauses (2s … 10 min cap); notifications are at-least-once (the service has no dedupe key);
"received" shown as check status right after submission; `-Dvisa.legalLimit` / `-Dvisa.checkLimit` (ISO-8601) exist only for testing.
