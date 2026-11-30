# Adoption applications on Dex (Python)

- `adoption/home_visit.py` – `HomeVisitFlow`: the home-visit job. Flow ID = visit number. Books once (reference `<visit>:<run id>`), polls with growing intervals, ends pass/fail/cancelled; graceful stop cancels at the service; 21-day Flow timeout (handler cancels at the service, outcome `timed_out`). `start_visit()` is the one start path (application and partner shelters).
- `adoption/application.py` – `AdoptionApplicationFlow` (Flow ID `application-<number>`). Visit -> counselor decision -> close. State changes (`decide`, `withdraw`, visit result) are serialized by one Attribute lock on `status`, so a withdrawal that commits first always wins; withdrawal after a decision changes nothing.
- `adoption/controller.py` – `Controller` (start, decide, withdraw, get_state, start/stop/get home visit) and a CLI.

Run: `pip install -r requirements.txt`; `dexcli dev --dex-port P`; set `DEX_SERVER_ADDRESS=127.0.0.1:P` and `DEX_TEST_SERVICES_URL`;
`python -m adoption.controller serve` then e.g. `python -m adoption.controller start A1 ann rex` / `state A1` / `decide A1 approve` / `withdraw A1`. `python scenarios.py` runs the journeys.

Assumptions: visit number = `visit-<application number>`; a visit that ends cancelled, timed out, or stopped by someone else declines the application; a counselor decision before a passed visit is ignored (returns current status); `stopped_visit_number` is set only when the visit was still going at withdrawal; a visit number already started by a partner for another application declines the application. Visit stop by Dex hard cancel runs no code, so use `stop_home_visit` (graceful stop + service cancel).
