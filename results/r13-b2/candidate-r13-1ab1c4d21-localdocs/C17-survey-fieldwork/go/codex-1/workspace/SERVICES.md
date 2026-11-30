# Provided services: respondent panels

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:62346`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Panel service

Runs the fieldwork of one questionnaire on one respondent panel and pays the respondents while it runs.

- The panel service starts fieldwork for a fieldwork number and accepts a reference chosen by the caller for that start, so a repeated start with the same reference starts it once; while the fieldwork is running, a start with another reference joins it, and after it has ended, a start with a new reference starts it again.
- Asked for the fieldwork's status by its fieldwork number, it answers running until the fieldwork ends, then the response count or a failure.
- Stopping running fieldwork there ends its payments, and its status is then stopped; a stop that arrives before the start stops that fieldwork as soon as the start arrives; stopping fieldwork that has already ended changes nothing.
- Each of these calls answers within a few seconds.

### `POST /panel/fieldwork`

Starts fieldwork on one panel and answers with its status.

Duration: Each of these calls answers within a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller for this start; a repeated start with the same reference starts it once
  - `fieldwork_number` (required): string
  - `panel_id` (required): string
  - `questionnaire` (required): string

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "fieldwork_number": "FW-1001-north",
  "panel_id": "north",
  "status": "running"
}
```

Failures and other results:

  - `fieldwork_fails`: the call answers as usual, and the job it starts ends with `{"status": "failed"}`. Use it to try fieldwork that fails.

### `GET /panel/fieldwork/{fieldwork_number}`

Returns the fieldwork's status: `running`, `completed` with `response_count`, `failed`, or `stopped`.

Duration: Each of these calls answers within a few seconds.

Path parameters:

  - `fieldwork_number`: the fieldwork number given at start

Response (200):

```json
{
  "fieldwork_number": "FW-1001-north",
  "status": "completed",
  "response_count": 120
}
```

### `POST /panel/fieldwork/{fieldwork_number}/stop`

Stops running fieldwork, which ends its payments, and answers with its status. A stop before the start arrives stops that start on arrival; fieldwork that already ended keeps its status.

Duration: Each of these calls answers within a few seconds.

Path parameters:

  - `fieldwork_number`: the fieldwork number given at start

Response (200):

```json
{
  "fieldwork_number": "FW-1001-north",
  "status": "stopped"
}
```

## Triggering failures and other results on purpose

The services succeed with their usual answer unless you ask otherwise. To test how your
application handles a documented failure or other result, register a fault:

```bash
curl -s -X POST "$DEX_TEST_SERVICES_URL/_control/faults" -H 'Content-Type: application/json' \
  -d '{"service": "<service>", "endpoint": "<endpoint>", "mode": "<failure>", "count": 1}'
```

- `service` and `endpoint` are the names below; `mode` is one of that endpoint's failures.
- `count` fails the next N matching calls; `for` (such as `"2h"`) instead fails every matching
  call that starts within that time from now. Give one of them. A failure that changes
  nothing answers at once.
- `match` (optional) limits the fault to calls whose request fields equal the given values,
  such as `{"reference": "abc"}`.
- `GET /_control/faults` lists active faults; `DELETE /_control/faults` removes them.

| Service | Endpoint | Failures |
| --- | --- | --- |
| `panel` | `start_fieldwork` | `fieldwork_fails` |

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
