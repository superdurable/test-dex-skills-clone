# Visa application process (Dex, Java)

- `VisaApplicationFlow` – the process (one Flow per application, Flow ID `visa-<applicationNumber>`).
- `VisaController` – minimal HTTP controller: start, pickup-slot choice, read state, long-poll `watch`, SSE `events`.
- `Services` – client for the provided portal/notification services (`DEX_TEST_SERVICES_URL`).

Run: `DEX_SERVER_ADDRESS=host:port PORT=8080 mvn -q compile exec:java` (needs a Dex server, e.g. `dexcli dev`).

Endpoints: `POST /applications`, `GET /applications/{n}`, `GET /applications/{n}/watch?since=<revision>`,
`GET /applications/{n}/events`, `POST /applications/{n}/pickup-slot {"slot":"..."}`.
