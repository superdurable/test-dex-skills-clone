# Visa application process (Dex, Python)

- `visa_app/process.py` – the Flow `VisaApplicationFlow` (one run per application, ID `visa-application-<number>`).
- `visa_app/services.py` – consulate portal and notifier stubs with fixed results.
- `visa_app/controller.py` – `VisaController`: `start_application`, `choose_pickup_slot` (the only user action), `get_state`, `watch_check_status`.
- `run_demo.py`, `run_demo_failures.py` – drive every path against `dexcli dev`.

Run: `dexcli dev -open=false -dex-port 28901 -web-port 28902`, then
`uv run python run_demo.py 127.0.0.1:28901 TAG` and `uv run python run_demo_failures.py 127.0.0.1:28901 TAG`
(use a fresh TAG per run). Check the graph: `dexcli visualize visa_app/process.py --python .venv/bin/python --json --out build/visa`.
