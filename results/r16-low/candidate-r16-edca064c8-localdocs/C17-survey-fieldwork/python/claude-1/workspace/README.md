# Fieldwork study (Dex, Python)

Install: `pip install -e .` (declares `dex-python-sdk==1.45.17`, `httpx`). Needs `DEX_TEST_SERVICES_URL`.
Run: `dexcli dev` (or `DEX_SERVER_ADDRESS=host:port`), then
`python -m fieldwork_study.controller worker`, and the controller commands listed in `controller.py`:
start-study, report, start-fieldwork, retry-fieldwork, stop-fieldwork, fieldwork.
`FIELDWORK_POLL_SECONDS` (default 10) sets the status-check interval.

## Design
- `FieldworkFlow` (Flow ID = fieldwork number, `FW-<study>-<panel>` for studies): starts the panel with
  reference `<flowid>:<runid>`, checks status on a Timer loop, a `request_stop` RPC (Channel) wins the wait and
  stops the panel. Flow timeout 30 days with a handler that stops the panel. Outcome stored in an Attribute.
- `StudyFlow` (Flow ID `study-<n>`): starts all fieldworks (ALLOW_IF_NOT_RUNNING; request ID derived from the details),
  not admitted = number running with different stored details; polls the fieldwork runs; full closes when all
  admitted ended; quick closes at ceil(n/2) ended (or all admitted if fewer), then asks the rest to stop.
  The report is the `report` Attribute, read by `report STUDY`.

## Assumptions / limits
- The SDK's `describe_flow`/`get_attributes` cannot target a run ID, so the study tracks the latest run of a fieldwork number
  (a retry of a closed fieldwork is therefore followed by the study).
- A fieldwork with the same details already running (e.g. started directly) is joined, not rejected.
- Panel-side `stopped` by anyone is reported as `stopped`; a fieldwork run that closed with no outcome is reported failed.
- Quick-study "stopped" = stop requests accepted by still-running fieldwork flows; the fieldwork flow performs the panel stop with retries.
- Verified locally: full study with a non-admitted panel, panel failure fault, direct stop, validation. The quick-study stop path was not exercised (the test panel finished all fieldwork at once).
