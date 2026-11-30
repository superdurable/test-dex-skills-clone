# Survey fieldwork

The Python worker runs two Dex flows. `FieldworkFlow` owns one job number and
its panel service lifecycle. `StudyFlow` starts or joins one fieldwork job per
panel and pins each job to an exact Dex run. It gathers launch references through a durable
queue and periodically reconciles terminal outcomes in bounded batches. Once a quick study reaches quorum, it requests stops
for outstanding runs and waits for confirmed outcomes before publishing its
report. A full study waits for every panel.

The panel service owns payments and response counts. Dex owns the fieldwork
deadline, the work to stop payments, and study results. Panel start references
are stable for one Dex run and change when an operator deliberately retries.
The stop action sends a durable command to the fieldwork flow. A 30-day Dex
timeout schedules the same provider cleanup. Reports are stored as Dex
Attributes and are readable for the server's closed-run retention period.

## Run the worker and controller

Use Python 3.11 or later and a running Dex Server. From this directory:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
export DEX_SERVER_ADDRESS=127.0.0.1:8801
# Set DEX_TEST_SERVICES_URL to the provided panel service URL.
.venv/bin/python controller.py worker
```

Keep the worker running while jobs are active. Use a second terminal with the
same environment for the controller commands. Starts return the accepted Dex
run ID. Reports and status are JSON.

```sh
.venv/bin/python controller.py start-study 1001 quick 'Questionnaire text' north south west
.venv/bin/python controller.py study-status 1001
.venv/bin/python controller.py study-report 1001

.venv/bin/python controller.py start-fieldwork FW-2001 east 'Questionnaire text'
.venv/bin/python controller.py fieldwork-status FW-2001
.venv/bin/python controller.py stop-fieldwork FW-2001
.venv/bin/python controller.py retry-fieldwork FW-2001 --request-id operator-retry-001
```

A stop command acknowledges the request. Read `fieldwork-status` for the
provider-confirmed result. Pass `--run-id` to `stop-fieldwork` to target a
specific run. Wait for a terminal result before retrying. Give each deliberate
retry a new request ID and reuse it when resending that command. Dex deduplicates
a resent retry while it is the latest run.

## Lifecycle conventions

- A study number identifies one study. Panel IDs within the study are unique.
  The generated fieldwork number is `FW-<study>-<panel>`. Components use
  letters, numbers, and dots directly. Panel hyphens are also preserved.
  Other characters are escaped as `_<hex code point>_`. Standalone fieldwork
  numbers use URL-safe path characters.
- An initial start joins a retained fieldwork job with the same number, panel
  and questionnaire, including a job that has already ended. An explicit
  retry opens a new run under the same fieldwork number. A study that has
  claimed a run keeps reporting the result of that run.
- Failed and stopped fieldwork count toward a quick study's quorum. A full
  report records stopped jobs as failures with their stop reason. A quick
  report lists completed or failed panels and the fieldwork numbers confirmed
  stopped. If a panel finishes while cleanup is underway, its actual outcome
  appears in the report.
- The worker polls panel status every five seconds and the study checks child
  outcomes every two seconds. The 30-day deadline is measured from Dex run
  acceptance. A worker and the panel service must be available to execute a
  stop. Dex resumes pending cleanup when they recover.
- Study reports are available until Dex expires the study run. Set the
  server's `retention.closedFlowDuration` to the agency's reporting window.

## Check the source

Run `./check.sh` with `dexcli` on PATH. It checks Python compilation and
renders both Flow Definition Graphs under `.local/graphs`.
