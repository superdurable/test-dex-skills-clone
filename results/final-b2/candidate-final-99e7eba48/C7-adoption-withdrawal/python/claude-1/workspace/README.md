# Adoption applications on Dex

Python, `dex-python-sdk==1.45.17`.

- `adoption/application_flow.py` – `AdoptionApplicationFlow` (flow ID = application number)
- `adoption/home_visit_flow.py` – `HomeVisitFlow` (flow ID = visit number; also startable/stoppable directly)
- `adoption/services.py` – fixed-result visit service stub (`-fail` suffix fails, `-slow` never finishes, else passes)
- `adoption/composition.py` – Worker/Client wiring and the cross-Flow calls
- `adoption/controller.py` – minimal controller; `python -m adoption.controller` runs a demo

Run: `dexcli dev` in one terminal, then `.venv/bin/python -m adoption.controller` or `.venv/bin/python -m pytest tests`.
Check graphs: `dexcli visualize adoption/<file>.py --schema-version 2.0 --json --out /tmp/x`.
