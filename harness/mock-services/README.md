# Mock services

Every case that names external services has `cases/<case>/services.json`. `run-one.sh` starts
one `server.py` per job on a free 127.0.0.1 port, gives the agent the base URL as
`DEX_TEST_SERVICES_URL`, writes `SERVICES.md` (generated from the spec) into the agent's work
directory, and stops the server by PID when the job ends. Agents call the provided services
instead of writing their own fakes; graders judge the calls, not fake code.

```bash
harness/mock-services/server.py validate cases/*/services.json
harness/mock-services/server.py describe cases/C1-expense-approval/services.json --base-url http://127.0.0.1:9999
harness/mock-services/server.py serve cases/C1-expense-approval/services.json --log /tmp/x.jsonl --port-file /tmp/x.port
harness/mock-services/test-server.py    # self-test
harness/mock-services/check-cases.py    # every long call's latency_text is in each PROMPT and names its bound
```

## Request log

Every request appends one JSON line to the log (`services-log.jsonl` in the job's output
directory, kept in `runs/`, and copied to graders as `services-log.jsonl`):

| Field | Meaning |
| --- | --- |
| `time`, `service`, `endpoint`, `method`, `path` | The call |
| `reference` | The value of the endpoint's `reference_field`, when it has one |
| `keys` | The endpoint's `key_fields` (business keys, such as a claim or box number) |
| `outcome` | `applied`, `duplicate` (same reference, not applied again), `no_op` (see `requires_applied`), `ok` (a read), `unavailable`, `timeout_after_apply`, a named outcome, `bad_request`, `not_found`, or `aborted_by_client` (the caller hung up during the latency) |
| `applied` | Whether this call changed the service's state |
| `status`, `seconds` | HTTP status and how long the call was open |

`harness/mock-services/summarize-log.py <log>` prints counts per endpoint, business keys with
more than one applied call (a duplicate effect), and business keys with several references (an
unstable reference).

## Spec format (`services.json`)

```json
{
  "title": "Provided services: payroll",
  "intro": "optional paragraph shown at the top of SERVICES.md",
  "services": [
    {
      "name": "payroll", "title": "Payroll service",
      "description": "one sentence", "behavior": ["plain-English facts from the PROMPT"],
      "endpoints": [ { "...": "see below" } ]
    }
  ],
  "faults": [ {"service": "...", "endpoint": "...", "mode": "...", "match": {"field": "value"}} ]
}
```

Endpoint fields:

| Field | Meaning |
| --- | --- |
| `name`, `method`, `path`, `description` | Required. `path` may hold `{param}` segments. |
| `kind` | `effect` (changes state; idempotent by `reference_field`), `query` (read-only), `paged` (read-only pages of a fixed ordered list), `record_status` (reads a record an effect created, with a status timeline), `record_update` (changes such a record), or `chat_completions` (an OpenAI-compatible scripted model). |
| `request`, `required` | Field name to description; required field names. GET endpoints read query parameters. |
| `path_params` | Path parameter name to description (for SERVICES.md). |
| `reference_field` | Effects only: a repeat with the same value returns the stored first response, logged `duplicate`. |
| `key_fields` | Business keys copied into the log. |
| `response` | Template. `{request.x}`, `{path.x}`, `{record.x}` (a whole-string placeholder keeps the JSON type), `{seq}` / `{seq:06}` (a global counter), `{id}` (random hex), `{now}`. |
| `response_example` | Shown in SERVICES.md. |
| `latency`, `latency_text` | A duration or range (`"200ms-2s"`, `"5m-20m"`) and its plain-English wording. The server scales it by `MOCK_TIME_SCALE` and caps it at `MOCK_MAX_DELAY_SECONDS`; SERVICES.md shows only `latency_text`. |
| `failure_modes` | Which outcomes a fault may trigger. Built in: `unavailable` (503, not applied) and `timeout_after_apply` (applied, held for `hold` = 30s scaled, then 504). |
| `outcomes` | Named outcomes: `{"obsolete": {"status": 409, "body": {...}, "apply": false, "description": "..."}}`. |
| `record_id_field` | Effects: the response field that names the record kept for `record_*` endpoints. |
| `record`, `record_param` | `record_*`: the effect endpoint (`service.endpoint`) whose records are read, and the path parameter or field that holds the record ID. |
| `timeline` | `record_status`: phases `{"after": "2h-3d", "status": "approved"}` or `{"after": ..., "status_choices": [{"status": "approved", "weight": 0.8}, ...]}` from the record's creation. Offsets are scaled; when capped, the whole timeline is compressed. |
| `requires_applied` | Effects: `{"field": "original_reference", "endpoints": ["service.endpoint", ...]}`. When no listed endpoint applied the reference in `field` (for example undoing an operation that never happened), the call answers normally but is logged `no_op` with `applied: false`. |
| `total_items`, `page_size`, `items_field`, `item`, `cursor_param` | `paged`: the list length, page size, the response field that holds the page (default `items`), an item template with `{index}` (1-based) and `{previous_index}` (null for the first), and the cursor parameter (default `cursor`). Responses add `next_cursor` (null on the last page). |
| `only_if` | `record_update`: `{"field": "status", "in": ["running"]}`. When the record's current value (timeline included) is not listed, the call answers with the current state and is logged `no_op`, `applied: false` (for example stopping a job that already ended). |
| `one_active_record` | Record-creating effects: `{"field": "status", "ended": ["completed", "failed", "stopped"]}`. The record is keyed by `record_id_field` (a business key), the call is deduplicated by `reference_field` (one start attempt). While that key's job has not ended, a start with another reference joins it (`duplicate_active`); after it ended, a new reference starts a new job. |
| `if_missing: "pending"` | `record_update`: an update for a key that has no record yet (its start may still be on the way) is kept and applied when the record is created; the start then answers with the updated state and is logged `cancelled_in_advance`, applied false. The update itself is logged `pending_until_start`. |
| `record_final` (in an outcome) | A fault mode on a record-creating effect: the call answers as usual and the job it starts ends with these fields at the last timeline phase, e.g. `{"status": "failed"}`. |
| `set` | `record_update`: fields written over the record (a template). |
| `script`, `default_reply`, `after_tool_reply`, `token_interval` | `chat_completions`: `[{"if_contains": "book", "tool_call": {"name": ..., "arguments": {...}}}, {"if_contains": "...", "reply": "..."}]`. Streams with `"stream": true` as server-sent events. |

A fault is taken when a call arrives, before its latency: a `for` outage fails every call that
starts inside it, and an outcome that applies nothing answers at once. Every matched business endpoint
request has a `request_id` (control-endpoint and unmatched-route lines have none); on SIGTERM the server logs each unfinished request as `in_flight_at_shutdown`
with its real `applied` state. `paged` endpoints with `list_key` (a template such as
`{path.branch_id}`) give each key its own `list_stride` block of numbers, so items never repeat
across keys. The summary counts applied calls whose optional business key is missing as
`unclassifiable_applied` instead of checking them.

Faults are off unless registered: statically in the spec's `faults` (for example a request
field that the PROMPT says triggers a failure), or at run time through `POST /_control/faults`
(described in SERVICES.md). A fault may only use the endpoint's documented `failure_modes`.
Random draws (latency within a range, timeline offsets, status choices) are deterministic per
`MOCK_SEED` and request.

## Rules for writing a spec

- Faithful to the PROMPT: an endpoint, latency, or failure mode appears only when the PROMPT
  states it for that call. Do not invent interaction shapes (no polling API for a call the
  PROMPT describes as one request).
- No Dex advice and no reference-answer detail: no Primitive names, no timeouts or heartbeat
  values, no hint at a design. The spec describes a service, as its vendor would.
- `harness/mock-services/server.py validate` and `check-cases.py` must pass. Every fact in the
  generated SERVICES.md is also stated in the PROMPT. A call that can take a minute or more
  states its one-call bound in the PROMPT with the exact `latency_text` (for example "One
  render call answers within 5 minutes."); rubric time budgets use only that bound.
