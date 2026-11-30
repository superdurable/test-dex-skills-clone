# Shelter adoption prototype

Requires Python 3.11+ and a compatible Dex server and CLI. Install with `python -m venv .venv`, then `.venv/bin/pip install -r requirements.txt`. Start `dexcli dev --open=false`, set `DEX_SERVER` to its printed server address (the default here is 127.0.0.1:8803), and run `.venv/bin/python controller.py worker` in a separate terminal.

Controller commands:

```
.venv/bin/python controller.py start A1 Alice Cat V1
.venv/bin/python controller.py state A1
.venv/bin/python controller.py approve A1
.venv/bin/python controller.py decline A1
.venv/bin/python controller.py withdraw A1
.venv/bin/python controller.py start-visit V2
.venv/bin/python controller.py visit-state V2
.venv/bin/python controller.py stop-visit V2
```

Use unique application and visit numbers; the two namespaces have `application-` and `visit-` prefixes. A visit result is fixed to pass by `visit_service_result`; editing that function to return `False` demonstrates a failed visit. A 21-day visit timeout maps to failure. Counselor decisions are accepted only after a pass. A withdrawal stops an active visit and records its number on successful stop. If the visit already ended, no visit is recorded as stopped. A request to withdraw after the application has closed is rejected by Dex.

This is a prototype, not a complete production implementation. In particular, simultaneous withdrawal/decision and stop/start races have not been verified against Dex, uncertain child start and stop outcomes are not reconciled, a visit whose parent is already closed can require retry of its report, and there is no controller command for retrying a failed visit. The fixed service completes immediately and does not establish the behavior of a real visit service, including cancellation of an already dispatched visitor. A real integration needs an idempotent cancellation contract and durable reconciliation. The two generated FDG definitions can be regenerated with `PATH="$PWD/.venv/bin:$PATH" dexcli visualize app.py --flow HomeVisit --schema-version 2.0 --json --out definitions/home-visit` and the same command with `--flow AdoptionApplication --out definitions/adoption`.
