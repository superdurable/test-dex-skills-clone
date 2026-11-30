# Survey studies

A `StudyFlow` owns the questionnaire, the panel list, the closing decision,
and the report. It fans out one durable branch per panel. Each branch starts
or claims a `FieldworkFlow` and follows that run until it ends. A full study
collects all outcomes. A quick study commits a stop signal for each remaining
branch when its quorum is reached, then collects the confirmed outcomes
before publishing its final report.

A `FieldworkFlow` owns one attempt at a fieldwork number. Its Steps start the
panel service with a run-specific reference, poll on a durable timer, and
stop payments on request or at the 30-day Flow timeout. RPCs queue requests
and Steps apply them. Dex stores the business state and reports. The panel
service owns the live job and payment status.

The worker process serves two Dex task queues. Study coordination uses
`survey-studies` and provider starts, polling, and payment cleanup use
`survey-fieldwork`.

## Run the worker

Use Python 3.11 or later and a Dex server. Install the released packages in a
virtual environment.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
./check.sh
```

Set `DEX_SERVER_ADDRESS` to your Dex server's host and port. For a new local
server, choose free ports and a state directory for this application.

```sh
dexcli dev --dex-port 8801 --web-port 8802 --zd-data-dir "$PWD/.local/dex-state" \
  --flow-rendering-dir "$PWD/.local/graphs" --open=false --connectors-mcp=false
```

In a separate terminal, activate the virtual environment and start the worker.
The worker reads `DEX_TEST_SERVICES_URL` at startup. The default Dex address is
`127.0.0.1:8801`. The worker checks for panel outcomes every 10 seconds by default.
For the accelerated test service, use `worker --poll-seconds 1`.

```sh
python -m survey worker
```

## Controller commands

The controller prints JSON to standard output. Start and stop commands
acknowledge the request. Use the state commands to see the results.

```sh
python -m survey start-study 1001 "Customer satisfaction" full north south
python -m survey start-study 1002 "Launch feedback" quick north south east
python -m survey study-state 1001
python -m survey study-report 1001

python -m survey start-fieldwork FW-2001 west "Independent panel survey"
python -m survey fieldwork-state FW-2001
python -m survey stop-fieldwork FW-2001
# Wait for fieldwork-state to show that the attempt has ended.
python -m survey retry-fieldwork FW-2001 --request-id ops-2001-retry-1
python -m survey fieldwork-state FW-2001
```

A study number identifies one study. Repeating a start with the same details
returns the same run. Each study requires 2 to 500 distinct panel IDs. Study
fieldwork numbers use the form `FW-1001-north`, with percent encoding in the
two components to keep them distinct. The study joins matching active
fieldwork, starts a fresh attempt when matching earlier work has ended, and
reports a panel failure if its fieldwork number belongs to different job
details.

A fieldwork number identifies a job with immutable panel and questionnaire
details. `retry-fieldwork` opens a new attempt after the previous attempt
ends. Reuse the request ID when repeating the same retry against its latest
run. A study tracks the attempt it initially claimed, including if an
operator later retries that fieldwork number. Add `--run-id` to a repeated
stop command to keep it scoped to the original attempt.

A completed panel contributes its response count. A failed, independently
stopped, or expired panel counts toward closure and appears as failed with a
reason. A quick study begins closure at the first observed quorum and finalizes
its report after the remaining branches confirm their outcomes. If a panel
finishes before its stop takes effect, it appears with the ended panels.
Before closure, `study-report` returns study state with a null report.

The 30-day cutoff starts when Dex accepts the fieldwork attempt. After the
cutoff, the worker calls the panel service to end payments and records the
confirmed outcome. Payment cleanup requires a connected worker and a
responsive panel service. Reports stay readable for Dex's configured closed
Flow retention period, which defaults to seven days in `dexcli dev`.
