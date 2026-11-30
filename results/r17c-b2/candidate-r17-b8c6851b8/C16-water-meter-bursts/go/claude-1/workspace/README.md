# Meter readings on Dex (Go)

- `meter/flow.go`: `MeterReadingsFlow`, one Flow per meter (`meter-<id>`). Readings queue in a Channel;
  one Step handles each in arrival order (consumption call keyed `meterId:sequence`, then leak check),
  increments the `readings-done` Attribute, and closes with `ForceCompleteIfChannelsEmpty`, so a quiet meter has no running Flow.
- `cmd/controller`: starts Worker+Client; `serve | submit METER SEQ LITERS | status METER | demo`.
  Env: `DEX_ADDRESS` (default 127.0.0.1:8801), `DEX_TEST_SERVICES_URL`.
  Run: `go run ./cmd/controller demo`.

Assumptions: progress (`status`) is per run (a new burst after the Flow closed starts a new run, count restarts);
a gateway resend is deduplicated by request IDs while the run is active or is the latest run; a resend after a different
later run is reprocessed, which the consumption service ignores (the leak check is repeated, harmless).
Services failing permanently are retried by Dex (default policy).
