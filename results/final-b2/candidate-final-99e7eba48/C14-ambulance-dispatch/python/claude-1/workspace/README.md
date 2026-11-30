# Ambulance dispatch (Dex, Python)

* `ambulance_dispatch/flow.py` – the Flow (one per incident, ID `incident-<number>`).
* `ambulance_dispatch/services.py` – fixed-result stand-ins for geocoding, station directory, rostering, dispatch service.
* `ambulance_dispatch/controller.py` – `DispatchController`: `start_incident`, `provide_manual_location`, `retry_dispatch`, `read_state` (location, provider, dispatched crews), `wait_until_finished`.
* `ambulance_dispatch/app.py` – Worker + Client wiring. `python -m ambulance_dispatch` runs a demo against `dexcli dev`.
* `tests/` – real-server tests (see header of the test file for the isolated `dexcli dev` command).

Check the graph: `dexcli visualize ambulance_dispatch/flow.py --schema-version 2.0 --json --out /tmp/fdg` (valid, no diagnostics).

## Assumptions
* Three geocoding lookups run as parallel Steps. The first location wins and cancels the rest; cancelling closes the open (billed) request. A provider is given up on after 3 failed attempts. If all three are given up, a dispatcher supplies the location (`provide_manual_location`).
* All five stations are asked in parallel. The first two answers are dispatched; remaining requests are cancelled and withdrawn (also explicitly for every non-chosen station, covering late answers). Late answers are never read.
* Dispatch reference = `<incident>:dispatch:<crew>`; the Step retries on timeout, so repeats carry the same reference. If dispatching still fails after 5 attempts, the Flow waits for a dispatcher's `retry_dispatch`.
* A station whose system keeps failing is given up on and recorded; if fewer than two stations ever answer the Flow keeps waiting (no business deadline was specified).
* No Summary/Display views or Dex Web Actions were added (the Python FDG profile for them wasn't available to me); dispatchers read state via the controller / Dex Web attributes.
