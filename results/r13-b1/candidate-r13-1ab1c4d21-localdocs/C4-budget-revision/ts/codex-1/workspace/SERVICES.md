# Provided services: approval and spreadsheet

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:50581`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Department approval service

Checks one department's budget adjustment.

- A check can take hours.

### `POST /approvals/checks`

Checks one department's adjustment and answers when the check is done.

Duration: One call to the approval service answers within 4 hours.

Request body fields:

  - `department` (required): string
  - `amount_usd` (required): number, the adjustment to the regional budget balance

Response (200):

```json
{
  "department": "Marketing",
  "result": "passed"
}
```

## Spreadsheet service

Keeps the shared regional budget sheet. Applying an adjustment takes three calls: open a revision draft, compute the revised figures, and save the revised sheet.

- Any of the three calls can fail.
- Computing the revised figures is a slow call that can take minutes.
- While computing, the service may report that the adjustment is obsolete.

### `POST /spreadsheet/revision-drafts`

Opens a revision draft of the budget sheet for one department's adjustment.

Duration: under a few seconds.

Request body fields:

  - `department` (required): string
  - `amount_usd` (required): number, the adjustment to the regional budget balance

Response (200):

```json
{
  "draft_number": "DRAFT-000042",
  "department": "Marketing"
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.

### `POST /spreadsheet/revision-drafts/compute`

Computes the revised figures in the department's open draft.

Duration: One compute call to the spreadsheet service answers within 5 minutes.

Request body fields:

  - `department` (required): string, the department whose draft is computed

Response (200):

```json
{
  "department": "Marketing",
  "status": "computed"
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.
  - `obsolete`: HTTP 409 `{"error": "the adjustment is obsolete", "outcome": "obsolete"}`, the adjustment is obsolete; nothing was computed.

### `POST /spreadsheet/revision-drafts/save`

Saves the department's computed draft as the revised budget sheet.

Duration: under a few seconds.

Request body fields:

  - `department` (required): string, the department whose draft is saved

Response (200):

```json
{
  "department": "Marketing",
  "status": "saved",
  "sheet_version": 42
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.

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
| `spreadsheet` | `open_draft` | `unavailable` |
| `spreadsheet` | `compute_figures` | `unavailable`, `obsolete` |
| `spreadsheet` | `save_sheet` | `unavailable` |

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
