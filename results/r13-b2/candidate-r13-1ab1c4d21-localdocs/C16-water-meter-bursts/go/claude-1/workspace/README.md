# Meter readings on Dex (Go)

- `meterflow/flow.go` – the process: one Flow per meter (`meter-<id>`).
- `cmd/controller` – starts Worker+Client, HTTP: `POST /readings` (JSON meter_id, sequence, volume_liters), `GET /meters/{id}` (progress).

Run: start `dexcli dev` (own ports/state dir), then
`DEX_ADDRESS=localhost:<dex-port> CONTROLLER_ADDR=127.0.0.1:8090 DEX_TEST_SERVICES_URL=... go run ./cmd/controller`.
