# Survey studies with Dex

Go 1.25+, Dex Go SDK v1.45.16, and dexcli v1.48.0. Run a local server and worker in separate terminals:

```sh
dexcli dev --open=false --connectors-mcp=false
go run . worker
```

In a third terminal, for example:

```sh
go run . start-study '{"number":"S1","questionnaire":"Q1","kind":"quick","panels":["north","south","west"]}'
go run . finish field-2-S1-north
go run . finish field-2-S1-south
go run . study S1
go run . fieldwork field-2-S1-west
```

The study number and panel identify the fieldwork as `field-<byte length of study number>-<study number>-<panel>`. The `finish`, `retry`, and `stop` commands accept a fieldwork number. `start-fieldwork '{"number":"F1","panel":"north","questionnaire":"Q1"}'` starts an independent job, and `fieldwork F1` reads it. Set `DEX_ADDRESS` to select a different server. Reads and action acceptance are asynchronous: read again to see the resulting committed state. Identifiers may not be reused. Use unique study numbers and nonempty distinct panel names without `/`.

The fixed panel function returns 100, or failure for panel names beginning `fail-`. `finish` represents the panel service signalling that fieldwork is ready to collect its count; this keeps the example interactive. The 30-day soft Flow timeout records a failure and reports it even without a command. A quick study requests a stop of each unfinished job and reads the committed outcome; jobs that finish during this operation appear among the outcomes. A stop represents ending payments in the fixed-service example; there is no real payment service.

## Design and limitations

Each study and fieldwork is a top-level Flow. A study starts jobs with stable request IDs and consumes outcome reports through one durable Channel. Study state is a bounded Attribute (at most 500 panels). Fieldwork records the outcome before a separate reporting Step; reports have stable request IDs. Quick closure reads each job after its stop request, allowing a concurrent completion to win. The 30-day deadline belongs to the fieldwork Flow, including independently started jobs. Dex retains the report as an Attribute after closure. No external database, UI, or credentials are used.

This is a partial implementation, not production-ready. `retry` submits another count request only while a fieldwork run is still open; it cannot reopen a fieldwork that has already recorded failure and closed. A study relies on its child reporting normally and does not reconcile a child whose Flow fails unexpectedly before reporting. These cases require a durable retry/attempt policy and reconciliation before deployment. A fixed stop outcome does not exercise cancellation of an actual paying provider. The stop loop is sequential and can take time for large studies. There is no authentication or authorization in this local controller.

Checks: `go test ./...`, `dexcli visualize model.go --flow StudyFlow --json --out /tmp/study-fdg --lint app`, and the same command with `FieldworkFlow`. For durable execution, keep the worker running. The local Dex Web URL is printed by `dexcli dev` (normally http://127.0.0.1:8802).
