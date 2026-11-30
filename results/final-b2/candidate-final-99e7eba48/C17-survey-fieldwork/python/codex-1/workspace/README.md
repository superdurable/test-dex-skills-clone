# Survey studies with Dex

Python 3.12; `dex-python-sdk==1.45.17`; verified with dexcli 1.48.0 and local server-zd 0.1.37. No real panel or payment service is called.

## Run locally

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
PATH="$PWD/.venv/bin:$PATH" dexcli visualize fieldwork.py --schema-version 2.0 --json --out definitions/fieldwork
PATH="$PWD/.venv/bin:$PATH" dexcli visualize study.py --schema-version 2.0 --json --out definitions/study
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-dev
```

Use the Server address printed by `dexcli dev` in the following commands. Run the worker in a separate terminal:

```sh
.venv/bin/python controller.py --server 127.0.0.1:8803 worker
.venv/bin/python controller.py --server 127.0.0.1:8803 start-study study-1 quick questionnaire panel-a panel-b panel-c
```

Fieldwork numbers for a study are deterministic. Find them with:

```sh
.venv/bin/python -c 'from study import fieldwork_number; print(fieldwork_number("study-1", "panel-a"))'
.venv/bin/python controller.py --server 127.0.0.1:8803 finish-fieldwork FIELDWORK_NUMBER
.venv/bin/python controller.py --server 127.0.0.1:8803 read-fieldwork FIELDWORK_NUMBER
.venv/bin/python controller.py --server 127.0.0.1:8803 read-study study-1
.venv/bin/python controller.py --server 127.0.0.1:8803 status study-1
```

The controller also supports `start-fieldwork NUMBER PANEL QUESTIONNAIRE`, `stop-fieldwork NUMBER`, and `retry-fieldwork OLD_NUMBER NEW_NUMBER`. The retry is a new independent business attempt; it does not change a study's completed report. Use `--help` for all arguments.

## Model and assumptions

* Study and fieldwork numbers share the Dex Flow ID namespace; choose unique study numbers and direct fieldwork numbers. Study-generated fieldwork numbers are stable hashes of the study number and panel. A study has 2–500 distinct panel names and a full or quick kind.
* Each fieldwork has an independent top-level Flow, a stable number, and a 30-day Dex Flow timeout configured at every application start. A timeout or external stop closes it by cancellation. The service is a fixed function: `100` responses, or a failure for panel names beginning with `fail:`. The `finish-fieldwork` command simulates the panel's completion signal, after which the Flow asks the service for the count. Waiting represents fieldwork in progress; there is no real respondent payment or cleanup integration.
* A full study waits for all terminal fieldwork. A quick study waits for at least the ceiling of half, requests cancellation of remaining fieldwork, then reconciles their terminal status and committed outcomes. A panel that finishes during cancellation appears among ended results. A stopped or timed-out job observed before the quorum is represented as failed in the report. A cancellation after a quick-study stop request is listed as stopped.
* A study launches all fieldwork with stable, request-bound start identities and disallows ID reuse. Its observing Step uses concurrent Dex terminal waits and checkpoints outcomes and stop intentions with heartbeats, allowing retries to reconcile accepted stops. The bounded collection contains at most 500 panels. Reports and fieldwork outcomes are retained Dex Attributes, read directly by the controller.
* The controller is a minimal trusted local operator boundary and does not provide authentication. A deployed installation needs an authenticated authorization boundary. No UI or external Connector is included.

The 30-day timeout depends on starts going through this application's `start_options`; do not start `FieldworkFlow` through an arbitrary client without those options. Real provider cancellation and payment guarantees need an idempotent provider stop integration before production use.
