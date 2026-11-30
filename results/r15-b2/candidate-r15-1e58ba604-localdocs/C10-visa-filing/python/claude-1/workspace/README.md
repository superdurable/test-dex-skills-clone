# Visa application process (Dex, Python SDK dex-python-sdk 1.45.17)

- `visa/flow.py` – `VisaApplicationFlow` (Flow ID = application number).
- `visa/services.py` – calls the provided portal/notification services (`DEX_TEST_SERVICES_URL`).
- `visa/app.py` – registry, Worker, Client wiring (`DEX_SERVER_ADDRESS`, default 127.0.0.1:8801).
- `visa/controller.py` – `VisaController` (`start_application`, `choose_pickup_slot`, `get_state`,
  `wait_for_change`, `is_finished`) plus CLI (`python -m visa.controller start|pick-slot|state|watch|worker`).
- `e2e*.py` – scenario scripts run against a local `dexcli dev`.

Run: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`, start `dexcli dev`, then
`DEX_SERVER_ADDRESS=... .venv/bin/python -m visa.controller worker` (or use the controller in-process).

## Model
Submit (portal reference `visa-<app no>`, 5 tries, then "submission failed" + staff notice) → parallel
`CheckSecurity` poll loop (first lookup at once, then 5s doubling to 15 min) and `OverdueWatch` 3-day Timer
("check overdue" + staff notice). Approved → "awaiting pickup slot" → RPC `choose_pickup_slot` → "completed".
Refused → "refused". Flow timeout of 14 days with Handler policy: withdraw case, notify traveler, "expired".
Watchers use the `version` Attribute (`wait_for_change`) to see updates without reloading.

## Assumptions
Terminal outcomes are recorded in the `status` Attribute (the Flow itself closes as completed). Pickup slot is a free
string; only the first slot after approval is accepted. A refused check sends no notification (not specified).
Repeated notifications are possible if a notify call is retried after a lost reply (the service has no dedup key).
