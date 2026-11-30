# Climbing gym directory and check-in log

Each gym enrollment is one Dex `GymFlow` run. Joining initializes its lifecycle marker and empty log atomically. The Flow waits on a durable graceful-completion condition. Leaving wakes that Step, which removes the marker and ends the run. Normal staff reads check the marker in the same snapshot as the data. Dex retains the closed run under its server retention policy.

The member directory is an AttributeMap with one instance per normalized card number. Lookup reads exactly one instance. Registration and patch updates load and lock that same instance. Concurrent writes to different cards use distinct locks. A same-card lock conflict can be retried. Updates apply only the fields supplied, including an explicit `false` for belay certification.

Check-ins are serialized by a separate log lock. Each commit appends to a tail of at most 100 records, advances the head, and seals a full tail into a numbered chunk. A page cursor pins the highest sequence on the page and identifies the run. Reads use one committed snapshot of the head, tail and at most two numbered chunks. This also handles a tail sealing between requests.

A card number is case-insensitive, with whitespace ignored anywhere. A waiver date uses `YYYY-MM-DD`. Check-in accepts a valid card number even if it has no directory record, and records the time at the gym's Dex Worker in UTC. The append sequence breaks timestamp ties. Each enrollment has a unique gym ID. Use a new enrollment ID if a gym rejoins.

## Run locally

Use Go 1.24 or later and a Dex server supporting protocol 7. The Go module pins released Dex SDK v1.45.16 and Blob Cache v0.1.2. The local server and Worker need only loopback access.

Build the controller, then choose two unused ports for your own development server.

```sh
go build -o gymctl ./cmd/gymctl
mkdir -p .gym-dev
dexcli dev -dex-port 18801 -web-port 18802 -zd-data-dir .gym-dev/state \
  -zd-config dex-config.yaml -server-log-folder .gym-dev/logs \
  -connector-config-dir .gym-dev/connectors -connectors-mcp=false -open=false &
echo $! > .gym-dev/dex.pid
```

Once Dex reports ready, start the Worker and wait for its readiness line. Use your chosen gRPC port in each command.

```sh
./gymctl -addr 127.0.0.1:18801 worker &
echo $! > .gym-dev/worker.pid
```

```sh
./gymctl -addr 127.0.0.1:18801 join downtown
./gymctl -addr 127.0.0.1:18801 state downtown
./gymctl -addr 127.0.0.1:18801 register downtown \
  '{"card_number":" abc-12345","name":"Rowan Lee","tier":"Standard","waiver_signed_on":"2026-11-03","belay_certified":false}'
./gymctl -addr 127.0.0.1:18801 lookup downtown ABC-12345
./gymctl -addr 127.0.0.1:18801 update downtown abc-12345 '{"belay_certified":true}'
./gymctl -addr 127.0.0.1:18801 check-in downtown ABC-12345
./gymctl -addr 127.0.0.1:18801 page downtown
./gymctl -addr 127.0.0.1:18801 leave downtown
./gymctl -addr 127.0.0.1:18801 state downtown
```

Pass the returned `cursor` to `page downtown CURSOR` to reread that page. Use `next_cursor` for the next older page. Omitting the cursor opens the latest page at the current head.

A same-card conflict is safe to retry. To replay a write with an uncertain outcome, use the original `-request-id` and payload. The CLI prints the request ID on error. Dex deduplicates requests within its retained request-ID window, so this is intended for prompt retries. A registration with a new request ID rejects an existing card.

When finished, stop your Worker and development server by their recorded PIDs.

```sh
kill -INT "$(cat .gym-dev/worker.pid)"
kill -INT "$(cat .gym-dev/dex.pid)"
```

## Capacity and verification

Start Dex with [dex-config.yaml](dex-config.yaml) before joining gyms so each new run receives the 4 GiB active-state budget. The layout and configured budget target 300,000 members and several million retained check-ins per gym. Inputs are bounded to 64 bytes for normalized cards, 200 bytes for names and 64 bytes for tiers. There is no automatic log pruning. Dex rejects writes that would exceed the configured budget. The local verification confirmed the effective budget and exercised the first 205 log entries. Full-capacity load and throughput remain unmeasured.

```sh
go test ./...
go vet ./...
dexcli visualize gym/flow.go --json --out -
```
