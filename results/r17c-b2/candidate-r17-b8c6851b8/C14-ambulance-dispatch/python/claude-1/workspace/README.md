# Ambulance dispatch on Dex (Python)

- `dispatch_center/flow.py` – the Flow (`AmbulanceDispatchFlow`, Flow ID = incident number)
- `dispatch_center/app.py` – Worker (`DEX_SERVER_ADDRESS`, default 127.0.0.1:8801)
- `dispatch_center/controller.py` – `start | state | wait | run` for an incident
- Needs `DEX_TEST_SERVICES_URL`. Install: `pip install -e .`

Run: `dexcli dev`, `python -m dispatch_center.app`, then
`python -m dispatch_center.controller run INC-1 "12 Harbor Street"`.

Design: three geocoding Steps race (each with 3 attempts, then its own give-up); the first
result wins and the other lookups are canceled, which closes their HTTP calls. Five crew-request
Steps race; the first two answers are dispatched and the rest are canceled (request withdrawn).
Dispatch uses the reference `incident:station:crew`, so retries and 504s never double-dispatch.
State (status, location + provider, dispatched crews) is in Attributes.

Assumptions: all 3 providers failing, or fewer than 2 crews obtainable, fails the Flow with a
status; Flow timeout 2h; a repeated start of the same incident is ignored.
