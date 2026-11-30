# Adoption applications on Dex (Python)

- `adoption/home_visit_flow.py` – `HomeVisitFlow`: the stand-alone visit job (Flow ID = visit number),
  polls the visit service, 21-day Flow timeout with a timeout handler. Start it only through `start_home_visit`.
- `adoption/adoption_application_flow.py` – `AdoptionApplicationFlow` (Flow ID = `application-<number>`).
- `adoption/services.py` – fixed-result visit service (`-FAIL` suffix fails, `-SLOW` never finishes, else passes).
- `adoption/app.py` – wiring (Registry, Worker, Client, cross-Flow start/stop/report).
- `adoption/controller.py` – submit, partner visit start, approve, decline, withdraw, read state.
- `adoption/demo.py` – four scenarios against a local server.

Run:

    uv sync
    dexcli dev                                   # default gRPC port 8801
    PYTHONPATH=. uv run python -m adoption.demo 127.0.0.1:8801
    dexcli visualize adoption/adoption_application_flow.py --language python --json --out /tmp/viz-app
    dexcli visualize adoption/home_visit_flow.py --language python --json --out /tmp/viz-visit
