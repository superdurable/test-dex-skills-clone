# Ambulance dispatch

One Dex Flow owns each regional incident. It races the three geocoders, commits the winning location, looks up the five nearest stations, then races those stations for two crews. Each race closes the losing HTTP requests at the response threshold, within the same Worker attempt. Each selected crew is dispatched in its own Dex Step with a stable reference derived from the incident and crew. Dex stores the incident, location, selected crews, and dispatch confirmations for the controller to read.

## Run it

Use Node.js 22 or 24, a running Dex Server, and the services in
[SERVICES.md](SERVICES.md). In the Worker and controller shells, optionally
set `DEX_SERVER_ADDRESS` to the server's gRPC address. It defaults to
`127.0.0.1:8801`. The Worker reads `DEX_TEST_SERVICES_URL` from its environment.
The SDK's local blob cache defaults to `.local/blob-cache` and can be moved
via `DEX_BLOB_CACHE_DIR`.

```sh
npm ci
npm run build
node dist/worker.js
```

After the Worker reports readiness, use a second shell in this directory.

```sh
node dist/controller.js start INC-1042 "12 Harbor Street"
node dist/controller.js status INC-1042
```

`start` returns the Dex Flow and run IDs when Dex accepts the incident.
`status` returns the stored stage, the location and winning provider once
known, and each dispatch outcome as it is recorded. A confirmed outcome
includes the station, crew, arrival estimate, dispatch number, and reference.
The same command reads retained completed and failed runs.

## Operating assumptions

- One incident number identifies one incident for the lifetime of the retained
  Dex run. Repeating `start` with the same incident number and address returns
  the existing run. A different address for that incident number is rejected.
  Intake is the only dispatcher action. The remaining stages are automatic.
- Each geocoder gets up to three attempts per race. Its failures and retry
  backoff do not hold up the other providers. The Worker counts fully received,
  valid responses in arrival order. If no provider succeeds, the incident
  closes in `needs_attention`.
- Each selected crew's dispatch Step retries independently, up to eight
  attempts with the same reference. If confirmation still cannot be obtained,
  the incident closes in `needs_attention` and keeps any successful receipt
  alongside the unconfirmed reference for reconciliation.
- A Worker interruption before a race commits can reopen requests on retry.
  The service contracts tie lookup and roster withdrawal to the live HTTP
  connection. Once selected crews commit in Dex, dispatch retries reuse the
  recorded selection and references.

Run `npm run check` with `dexcli` installed to compile the app and validate
the Flow definition.
