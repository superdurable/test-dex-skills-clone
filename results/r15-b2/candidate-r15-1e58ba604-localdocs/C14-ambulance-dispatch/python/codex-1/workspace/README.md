# Ambulance dispatch

One Dex Flow owns each incident. The controller takes an incident number and the caller's address. The incident number uniquely identifies the report, and starting the same report again returns the existing run. All later work is automatic.

- Dex starts three geocoder Steps in parallel. Each has three attempts. The first successful result committed to Dex wins. The selecting Step records that location and cancels the losing Steps, closing their HTTP requests. If all three exhaust their attempts, the incident fails.
- The directory Step queries the five nearest stations using the committed location. Dex starts one cancellable request Step per station. The selector commits the first two offers in result order and cancels the other requests in the same decision that schedules both dispatches.
- Each dispatch runs in its own Step. Its reference derives from the incident number and crew ID, so a timeout or replay reuses the same reference. Dex stores the two confirmations separately. If retries are exhausted, both outcomes are collected before failing the run. Confirmations remain available for crews the dispatch service acknowledged.
- The controller reads the incident, selected location and provider, crew offers and arrival estimates, and confirmed dispatches from Dex. The supplied HTTP services own their external effects. There is no separate application database.

## Run locally

Requires Python 3.11 or later, a reachable Dex server, and the services in [SERVICES.md](SERVICES.md). The Worker reads their base URL from `DEX_TEST_SERVICES_URL`.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Use the address of your Dex server in both terminals. The controller defaults to `127.0.0.1:8801`. If starting a separate `dexcli dev`, choose two free ports and its own state directory.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8801
.venv/bin/python controller.py worker
```

After the Worker prints that it is ready, run these commands in another terminal.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8801
.venv/bin/python controller.py start INC-1042 "12 Harbor Street"
.venv/bin/python controller.py status INC-1042
.venv/bin/python controller.py wait INC-1042 --timeout 60
```

`start` returns the incident, Flow, and run IDs. It accepts a repeat with the same incident number and address and rejects a different address for that incident number. `status` returns JSON while the incident is active and after it closes. A crew appears in `dispatched_crews` only after a service confirmation. `wait` prints final state when the run closes and exits with a nonzero status if the run fails or the wait expires. A wait timeout leaves the incident running.

Run `./check.sh` with `dexcli` on your PATH to regenerate the FDG 2.0 definition, compile the Python files, and validate Worker registration definitions.

## Assumptions

- The incident number is unique to one report. Starting the incident is the only dispatcher action that changes it.
- When replies are close together, the order in which Dex commits successful results determines which ones win.
- Each geocoder gets up to three attempts. Each dispatch gets up to eight attempts. If a dispatch still has no confirmation, the Flow reports failure and retains any confirmations it received.
