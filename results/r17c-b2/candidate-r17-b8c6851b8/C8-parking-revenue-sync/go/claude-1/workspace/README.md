# Parking takings sync (Dex, Go)

- `parkingsync/flow.go` – the process: one `ParkingSyncFlow` per sync agreement.
- `parkingsync/app.go`, `ledger_http.go` – Worker/Client wiring, HTTP clients for the provided services.
- `cmd/controller` – minimal HTTP controller (no UI).

Run: `DEX_ADDRESS=<dex grpc addr> DEX_TEST_SERVICES_URL=<url> CONTROLLER_ADDR=127.0.0.1:8080 go run ./cmd/controller`

| Action | Call |
| --- | --- |
| Start (e.g. 360 exports) | `POST /agreements/{id}` `{"totalExports":360}` |
| Export next now | `POST /agreements/{id}/export-now` |
| Skip next export | `POST /agreements/{id}/skip-next` |
| Retry / skip a failed export | `POST /agreements/{id}/exports/{n}/retry` or `/skip` |
| State | `GET /agreements/{id}` (done count, booked/skipped, failed exports + reason) |

Design: `scheduleExport` waits 6h or an operator command; whichever fires is export N and the next
6h wait starts. The export itself runs as a parallel Step (`runExport`, 3 attempts, reference
`{agreement}/export-{n}`), so a slow export never shifts the rhythm. After 3 failed tries
`recordFailedExport` stores the reason and `awaitOperatorDecision` waits per export for retry/skip.
`recordResolved` counts exports and completes the agreement when all are booked or skipped.
