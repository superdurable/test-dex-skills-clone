# Survey studies in Dex

This Go/Dex process and CLI controller use one StudyFlow per study and one independently addressed FieldworkFlow per panel. Fieldwork numbers are `<study-number>-001`, `<study-number>-002`, and so on. Full studies wait for every outcome. Quick studies request stops after ceil(n/2) outcomes and finalize after the remaining jobs report their outcomes. Jobs that finish during the stop race are reported as completed or failed; jobs that accept the stop are reported as stopped.

Every start sets a 30-day Dex flow timeout. On timeout the fieldwork records a failure. The sample service returns 42 responses, or a fixed failure for panel names beginning with `fail`. A 5–9 second durable timer simulates different panel completion times. There is no real respondent payment or external service. A real integration must actually stop the panel service and handle idempotency and uncertain outcomes.

Start a Dex Server and Worker in separate terminals. The CLI defaults to `127.0.0.1:8801`; use the Dex Server address printed by dexcli dev if the port is occupied.

```sh
dexcli dev --open=false --connectors-mcp=false
DEX_ADDRESS=127.0.0.1:8801 go run . worker
```

Examples:

```sh
go run . start-study '{"number":"S1","questionnaire":"Q1","kind":"quick","panels":["a","d","b"]}'
go run . report S1
go run . start-fieldwork '{"number":"F1","panel":"a","questionnaire":"Q1"}'
go run . fieldwork F1
go run . stop F1
go run . retry F1 request-1
```

Use distinct nonempty panel names and 2–500 panels. Study and fieldwork numbers must be globally unique within their respective namespaces. Retry while running queues another attempt. Retry after a job has ended starts a new run with the same fieldwork number and a fresh 30-day deadline. Supply a unique retry request ID per intended retry; reuse it when repeating that retry. A completed study report is a snapshot and is not rewritten by later independent retries.

`report` returns the current report, including whether it is complete. `fieldwork` returns running or the terminal outcome. The local CLI has no authentication; deployed actions need a trusted authorization boundary. Use a continuously running Worker for processing and timeouts.

Run `./check.sh` for compilation and FDG validation. The 30-day timeout, 500-panel scale, retries across process failures, and external integrations have not been verified end-to-end.
