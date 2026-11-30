# Ambulance dispatch

One Dex Flow owns each incident number. The start action records the caller's
free-text address and starts three independent geocoding Steps. Each provider
gets three attempts. The first successful Step commits the location and
cancels the other lookups. If all providers exhaust their attempts, the
incident fails visibly.

The directory supplies the five stations. The rostering Step opens all five
HTTP requests and closes the outstanding connections as soon as it has two
offers. It commits those offers before dispatch begins. A restart before that
commit can repeat rostering because the service contract supplies
connection-based withdrawal and no request identifier for reconciliation.

Each selected crew has its own dispatch Step and durable result. Every
attempt for that crew uses a reference derived from the incident number and
crew ID. A timeout after dispatch is retried with that reference. The Flow
waits for both dispatch outcomes so a failure to confirm one crew cannot
discard the other crew's confirmation.

## Run locally

Use Node.js 22 or 24, npm, and a running Dex server. The verification stack
used dexcli 1.48.1 with the pinned `@superdurable/dex` 1.45.17.
The service base URL comes from `DEX_TEST_SERVICES_URL`.

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

Set `DEX_SERVER_ADDRESS` to the server's gRPC address. The controller binds
to loopback. Set `PORT=0` to have it choose a free port and print the
address. The local SDK cache defaults to `.dispatch-cache` and can be
configured with `DEX_BLOB_CACHE_DIR`.

## Controller

Start an incident by submitting its number and address. The response is
HTTP 202 with the Dex Flow and Run IDs and a `Location` header for the
state endpoint.

```sh
curl -i -X POST http://127.0.0.1:3000/incidents \
  -H 'Content-Type: application/json' \
  -d '{"incident_number":"INC-123","address":"12 Harbor Street"}'
```

Read the current state by incident number, URL-encoding it when needed.

```sh
curl http://127.0.0.1:3000/incidents/INC-123
```

The response includes the lifecycle status, the winning provider and
coordinates, the selected crews with arrival estimates, and the confirmed
dispatch receipts. `dispatched` means both receipts are recorded.
A failed incident may still include confirmed dispatches. A crew marked
`unconfirmed` may already be on its way.

An incident number identifies one incident while its Dex run is retained.
Submitting the same number and address again attaches to that run.
Submitting a different address for the same number returns HTTP 409.
The workflow proceeds automatically after submission.

## Verify

`npm run check` builds the project and validates its Dex Flow graph.
Local verification used the provided services and covered a normal
dispatch, an unavailable geocoder, all geocoders reaching their retry
limit, and a 504 after dispatch. The HTTP client also reported aborts for
both losing geocoders and all three unselected station requests on a
successful run.

Dex uses the first successful geocoding result to commit. The rostering
Step takes the first two distinct crew replies in HTTP completion order,
independent of station distance or arrival estimate. Dispatch is attempted
up to eight times per crew before reporting an unconfirmed outcome.
