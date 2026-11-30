# Parking sync agreement (Dex, Go)

- `sync/flow.go`: `ParkingSyncAgreementFlow` (Flow ID = agreement ID).
- `cmd/parkingsync`: Worker + HTTP controller. Run: `dexcli dev` (note the Server address), then
  `DEX_TEST_SERVICES_URL=... ./parkingsync -dex <server:port> -listen 127.0.0.1:8090`.

Controller:
- `POST /agreements {"id","total"}` start
- `GET /agreements/{id}` status (done, booked, skipped, failed exports with reasons awaiting decision)
- `POST /agreements/{id}/export-now`, `/skip-next`
- `POST /agreements/{id}/exports/{n}/retry|skip`

Assumptions: a skipped export (operator skip or skip of a failed export) counts as done; "now"/"skip"
commands apply to the next unstarted export; a command arriving the instant the 6h timer fires applies to the
following export; commands are rejected once all exports have been started. Booking reference is
`<agreement>/export-<n>`. Rhythm restart after a manual action = fresh 6h Timer. Retry after a failure
gets another 3 tries.
