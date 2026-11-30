# Visa application process (Dex, Python)

Setup: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`
Run: start a Dex server (`dexcli dev -dex-port 18801 -web-port 18802`), then
`export DEX_SERVER_ADDRESS=127.0.0.1:18801` (default 127.0.0.1:8801) and use `controller.py` (see its docstring):
`worker`, `start`, `choose-slot`, `status`, `watch`, `result`.

- `visa/flow.py`: `VisaApplicationFlow` (Flow ID `visa-application-<number>`, 14-day Flow timeout with a timeout handler that withdraws the case, notifies the traveler, records "expired").
- Live status: `revision` Attribute bumps on each visible change; `controller.wait_for_change` waits on it (Attribute-match wait), `get_status` reads current state at any time.

Assumptions: submission/overdue/refused/expired/pickup-chosen all close the Flow; "check overdue" is measured from the committed submission time; polling backs off 5s→120s; notifications have no dedupe key so a crash right after a send could repeat a message; an expiry that fires while the submission call is still in flight sees no case number yet and cannot withdraw; pickup choice allowed once, only after approval.
