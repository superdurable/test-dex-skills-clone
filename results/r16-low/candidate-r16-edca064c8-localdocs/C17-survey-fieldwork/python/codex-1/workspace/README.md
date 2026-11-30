# Survey fieldwork on Dex

A study and each fieldwork number have separate top-level Dex Flows. The study
fans out one admission Step per panel. An active fieldwork run is shared when
its panel and questionnaire match. A conflict is recorded as not admitted.
Once admitted, the study follows the exact Run ID through completion and
cleanup. The study stores its report in Dex so it can be read after closure.

Each fieldwork run uses its Dex Run ID as the panel service start reference. A
durable wait races status polling against stop requests. The fieldwork Flow's
30-day timeout queues a stop even when no study is watching it. The Flow
records the provider's terminal result before releasing its fieldwork number
for retry.

A quick study enters cleanup at the first reconciliation that observes its
quorum. It waits for provider-confirmed outcomes before publishing the final
report. Jobs that finish naturally during cleanup are reported as ended.

## Run the worker

Install the project in a Python 3.11 or newer environment and point it at your
Dex server. Start the worker with the provided `DEX_TEST_SERVICES_URL` in its
environment.

```sh
python -m pip install .
export DEX_SERVER_ADDRESS=127.0.0.1:8801
market-research worker
```

The worker uses durable timers to poll every two seconds by default. Set
`DEX_POLL_SECONDS` on the worker to use another whole-second interval.
Keep a worker attached to Dex so accepted provider calls and deadline cleanup
can run. Dex retains closed reports according to the server's retention policy.

## Start a study and read its report

Save this example as `study.json`. Use the explicit fieldwork number to refer
to a job other teams can already start. A plain panel ID uses the convention
`FW-<study_number>-<panel_id>`.

```json
{
  "study_number": "1001",
  "questionnaire": "Product feedback v1",
  "kind": "quick",
  "panels": [
    {"panel_id": "north", "fieldwork_number": "FW-1001-north"},
    "south",
    "west"
  ]
}
```

```sh
market-research study-start study.json
market-research study-report 1001
```

The report is JSON and includes its current phase, ended panels, stopped
fieldwork numbers, panels refused at admission, and active panels. A quick
study's quorum is rounded up from the original panel count. It also closes
when every admitted run has ended, even below quorum. The report uses the
first observed terminal outcomes, so several panels may finish together and
take it above quorum. In a full study, a stopped fieldwork run is reported
as a failure with the stop reason.

## Operate an independent fieldwork job

```sh
market-research fieldwork-start FW-1001-north north 'Product feedback v1' --request-id start-north-1
market-research fieldwork-status FW-1001-north
market-research fieldwork-stop FW-1001-north
market-research fieldwork-retry FW-1001-north --request-id retry-north-1
```

A stop is accepted as soon as Dex has created the run, including during the
panel service start. It is applied by the worker and confirmed by
`fieldwork-status`. Use `--run-id` with `fieldwork-stop` or
`fieldwork-status` to address a particular run. A retry uses the latest
request details. A new logical attempt uses a new request ID. Reuse the ID
to resend the same command after an uncertain response while that run is
still the latest.

This application assumes all fieldwork starts and retries for a number go
through its Dex admission path. The panel service addresses stops only by
number, so Dex retains ownership of that number until it has recorded the
terminal result. Dex starts the 30-day clock when it accepts the fieldwork
run. At the deadline a worker sends the stop to the panel service.
