# Visa application process (Dex, Python)

Install: `python -m venv .venv && .venv/bin/pip install .` (deps in pyproject.toml).
Run: `DEX_TEST_SERVICES_URL=... python -m visa_app.app worker`, then the controller
(`start <app_no> <traveler> [docs...]`, `slot <app_no> <slot>`, `state <app_no>`, `watch <app_no>`).
`DEX_SERVER_ADDRESS` defaults to 127.0.0.1:8801. Code: `visa_app/flow.py` (Flow), `visa_app/app.py`
(worker + `Controller`), `visa_app/services.py` (portal/notification HTTP calls).

Assumptions
- Flow ID = `visa-application-<application number>`; starting twice is a no-op.
- Submission reference is `visa-submit-<application number>` (portal dedups); 5 attempts, then
  "submission failed" + staff notice.
- Check is polled with a Timer (5s doubling to 10 min); "check overdue" (3 days) and "refused" are
  terminal states, overdue notifies staff and does not withdraw the case.
- Pickup slot is accepted only after approval (`choose_pickup_slot` returns False otherwise).
- 14-day limit = Flow timeout with a handler: withdraw case, record "expired", notify traveler.
- Live status: `watch` reads the committed attribute and waits for changes (attribute-match wait);
  late openers just read `state`. Notifications may repeat if a retry follows a lost reply.
- `VISA_FLOW_DEADLINE_SECONDS` only shortens the 14 days for testing.
