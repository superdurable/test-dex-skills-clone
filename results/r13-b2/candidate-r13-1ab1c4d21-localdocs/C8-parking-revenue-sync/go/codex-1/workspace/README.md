# Parking treasury sync

Each agreement is one Dex Flow. Its ID is the agreement ID sent to both services. Its start input fixes the export count. The first slot is due six hours after Dex starts the run. The schedule step uses the stored due time to compute the next due time and starts collection in parallel with the next wait.

An operator override claims the next unclaimed slot, cancels its timer, and schedules the following slot six hours from the override. The scheduler and mutating RPCs share a short state lock. At the timer boundary, the first operation to claim the slot under that lock wins. An override can run while an earlier export is still being booked. The meter service defines each period by its export number, including periods an operator skips.

The collection step reads the amount in cents. The booking step keeps that amount and uses the same treasury reference across automatic and manual retries. Each round permits three attempts. Exhausted attempts create a failure record with the reason, export number, and round. Resolving one failure leaves the schedule and other failures alone. Booked and skipped slots both count as done. The Flow completes when every slot is done, with no deadline for an operator to resolve failures.

The Go controller starts and reads runs through the released Dex SDK and submits typed RPCs for operator actions. The worker calls the provided services over HTTP.

## Run locally

Use Go 1.24 or later and point the controller and worker at the same Dex Server. For an isolated local instance, choose free ports and a fresh state directory.

```sh
dexcli dev -dex-port 8801 -web-port 8802 -zd-data-dir .dex-data -connectors-mcp=false -open=false
```

In a separate shell with `DEX_TEST_SERVICES_URL` set to the supplied services, build and start the worker.

```sh
go build -o parking ./cmd/parking
./parking worker
```

The controller defaults to Dex at `127.0.0.1:8801`. Set `DEX_SERVER` or pass `-server HOST:PORT` before the command to use another address. Use a unique agreement ID for each new agreement.

```sh
./parking start city-meters 360
./parking status city-meters
./parking run-now city-meters
./parking skip-next city-meters
./parking retry-failed city-meters 12 1
./parking skip-failed city-meters 18 1
```

`status` reports the next deadline, booked and skipped counts, done count, in-flight count, and pending failures keyed by export number. After starting, the first deadline appears once a worker initializes the agreement. Use the failure's current round from `status` when addressing it. A manual retry that exhausts its attempts returns as a higher round.

A successful action reports the affected export number. If a start or action returns an uncertain result, repeat the same command with its original ID via `./parking -request-id ID …`. Use that ID only for that command and retry promptly while Dex retains it. Treasury booking references are `parking:<agreement-id>:<export-number>`. A manual retry keeps the original reference even when a booking response was lost. For a transport error, the ledger may already have accepted the booking, so only a retry can confirm the result through the supplied API.

## Check the source

```sh
go test ./...
go vet ./...
go build ./...
dexcli visualize ./internal/parking/agreement.go --language go --flow ParkingAgreement --json --out - --open=false
```
