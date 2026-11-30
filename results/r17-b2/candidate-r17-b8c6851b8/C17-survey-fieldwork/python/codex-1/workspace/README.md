# Panel studies

## Process model

- A study number identifies one study Flow. Its first Step fans out admissions for every panel. Each admission starts a top-level fieldwork Flow or claims the existing run if the immutable panel and questionnaire match. It records the exact run ID. Each admitted branch observes that run on durable Timers and sends its terminal result to the study's coordinator through a durable Channel.
- The coordinator records admissions and terminal results. The quick threshold is the smaller of the admitted count and half the original panel count rounded up. When the threshold is met, it sends a run-scoped stop request for each unresolved admission in parallel. It publishes the final report after those runs settle. The full study waits for all admitted results. Both kinds include rejected admissions in their report.
- A fieldwork number identifies a top-level fieldwork Flow across retries. Each run starts the panel service with its immutable run ID as the provider reference. The Flow polls until the provider returns a terminal status. A stop RPC, or the 30-day Flow timeout handler, signals the run's stop branch. The start, status and stop Steps share a Dex lock so that a run closes with a confirmed provider outcome and releases the number for reuse. A stop racing an unconfirmed start is reconciled after the start is confirmed. Transport errors retry with bounded calls and durable waits.
- Dex stores the request, current study state, final outcomes and report. The panel service owns respondent payments and provider status. A study reconciles a child that closes without an outcome as a failure.

## Install and run

Install with Python 3.11 or later.

```sh
python -m pip install .
```

Point the Worker and controller at the same Dex Server. Set `DEX_TEST_SERVICES_URL`
to the provided panel service URL in the Worker environment.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8801
panel-studies worker
```

Wait for `Worker ready`, then use the controller from another terminal with
the same `DEX_SERVER_ADDRESS`. Commands return JSON on success and exit nonzero
on errors.

```sh
cat > study.json <<'JSON'
{
  "study_number": "1001",
  "questionnaire": "Q-42",
  "kind": "quick",
  "panels": [
    "north",
    {"panel_id": "south", "fieldwork_number": "FW-south-1001"},
    "west"
  ]
}
JSON

panel-studies start-study study.json
panel-studies get-study 1001

panel-studies start-fieldwork FW-2001-east east Q-42
panel-studies get-fieldwork FW-2001-east
panel-studies stop-fieldwork FW-2001-east
panel-studies retry-fieldwork FW-2001-east --request-id retry-2001-1
```

The report appears under `report` in `get-study` when the study is complete.
Before it closes, the same command returns admission and outcome progress.
`stop-fieldwork` acknowledges the durable stop request. Read the fieldwork
until its status is terminal to confirm the payment stop.

## Behavior and assumptions

- Identifiers and questionnaire values are strings. A bare panel ID derives
  its fieldwork number as `FW-<study_number>-<panel_id>`. Supply a panel object
  to specify an existing number. Panel IDs and fieldwork numbers are each
  unique within a study.
- All teams use this application's fieldwork entry points. Matching means
  the same fieldwork number, panel ID and questionnaire. A matching active
  run can be shared. A study tracks the admitted run even when another team
  later retries that number.
- Completed, failed, and explicitly stopped runs are terminal. An early stop
  by an operator or the deadline counts toward a quick study's quorum. The
  quick study's `stopped_fieldwork_numbers` lists confirmed stops initiated
  by that study during closure. Full reports present stops as failed
  fieldwork with the stop reason.
- A repeat of the same study input returns the existing run during Dex
  retention. A fieldwork retry reuses the request details of the latest run
  and requires it to have settled. Use the same `--request-id` with the same
  command and input when resending a direct start or retry. Use a fresh ID
  for a new operation.
- Reports are available while Dex retains their runs. Set server retention
  for the required reporting window. The 30-day deadline is measured from
  fieldwork Flow creation. The Worker and panel service must be reachable
  to apply the provider stop. Polling defaults to three seconds for the
  provider and two seconds for study reconciliation. Override those
  intervals with `PANEL_STATUS_POLL_SECONDS` and `STUDY_RECONCILE_SECONDS`.

## Source checks

```sh
python -m compileall -q panel_studies
dexcli visualize panel_studies/fieldwork.py --json --out -
dexcli visualize panel_studies/study.py --json --out -
```

Both graphs target the released SDK and CLI. The analyzer can show
`start_input_unresolved` for the shared dataclasses used by the controller.
