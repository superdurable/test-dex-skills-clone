# Ambulance dispatch

Each incident number identifies one Dex Flow. Starting the incident is the dispatcher action. Location, crew selection, and dispatch run automatically.

Three independent lookup Steps race. The first successful commit records the location and provider, cancels the remaining lookups, and starts the directory lookup. Each provider gets three attempts. Exhaustion by all three fails the incident.

The directory supplies five distinct stations. Five independent rostering Steps report offers to a FIFO channel. The selection Step takes the first two committed offers, cancels the remaining requests, and durably schedules a separate dispatch Step for each selected crew. Every attempt to dispatch a crew uses the same incident-and-crew reference. Each dispatch branch saves its own result, including an unconfirmed outcome if retries expire.

Dex is the source of incident state. A dispatcher can read the chosen location, selected crews, and dispatch receipts through the command-line controller.

## Run locally

Use Node.js 22 or 24, a running Dex Server, and the services described in [SERVICES.md](SERVICES.md).

```sh
npm ci
npm run build
export DEX_SERVER_ADDRESS=127.0.0.1:8801
node dist/worker.js
```

The worker reads `DEX_TEST_SERVICES_URL` at startup. Wait for its ready message. In a second shell with the same Dex address, run the controller.

```sh
node dist/controller.js start INC-1001 "12 Harbor Street"
node dist/controller.js state INC-1001
```

`start` returns the incident, Flow, and run identifiers. Repeating it with the same incident number and exact address returns the same run. A different address for that incident number produces a conflict. `state` returns the current phase, the chosen provider and coordinates once known, and each selected crew's arrival estimate and dispatch outcome. Each confirmed outcome includes the service's dispatch number. The controller returns a nonzero exit code on errors.

`npm run verify` compiles the application and validates the Flow definition with `dexcli visualize`.

## Assumptions and failure handling

- Incident numbers are unique and have no surrounding whitespace of significance. The address is sent as entered.
- Dex commit order decides the winner when independent responses reach the workflow close together. Cancellation closes pending HTTP calls. An offer already sent by a station can still arrive during cancellation, and only the first two committed offers can be dispatched.
- A geocoder, directory lookup, or station request gets up to three attempts. If all geocoders fail or fewer than two stations can supply a crew, the incident fails with a reason.
- Each selected crew gets up to eight dispatch attempts using its original reference. If no receipt can be confirmed, the output shows `unconfirmed` and the reference for that crew. A confirmation for the other crew remains visible.
