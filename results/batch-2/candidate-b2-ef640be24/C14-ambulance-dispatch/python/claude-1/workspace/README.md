# Ambulance dispatch (Dex, Python)

- `dispatch_app/flow.py` – `AmbulanceDispatchFlow`, one run per incident (`incident-<number>`).
- `dispatch_app/services.py` – fixed-result stand-ins for geocoding, station directory, rostering, dispatch.
- `dispatch_app/controller.py` – `report_incident` (the only user action), `get_incident`, `wait_until_finished`.
- `run_demo.py HOST:PORT` – end-to-end run against `dexcli dev`.

Setup: `uv venv .venv && uv pip install --python .venv/bin/python -r <(echo dex-python-sdk==1.45.17)`.
Check graph: `dexcli visualize dispatch_app/flow.py --flow AmbulanceDispatchFlow --schema-version 2.0 --json --out build/flow`.
