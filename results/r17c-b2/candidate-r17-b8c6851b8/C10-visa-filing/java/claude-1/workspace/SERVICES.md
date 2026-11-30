# Provided services: consulate portal and notifications

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:58597`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Consulate portal

Takes visa applications, runs the consulate's security check, and withdraws cases.

- A submission returns a case number.
- It accepts a reference chosen by the caller and treats repeats with the same reference as one submission.
- It can refuse a submission; a later try may be accepted.
- The security check takes from a few hours to 3 days.
- The portal sends no notice when the check changes; it only answers status lookups: received, in review, approved, or refused.

### `POST /portal/applications`

Submits one visa application and returns its consulate case number.

Duration: under a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller; repeats with the same reference are one submission
  - `application_number` (required): string
  - `traveler` (required): string
  - `documents` (optional): list of strings

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "case_number": "CASE-000042",
  "reference": "your-reference"
}
```

Failures and other results:

  - `refused`: HTTP 422 `{"error": "submission refused by the consulate portal"}`, the portal refused the submission; nothing was submitted.

### `GET /portal/cases/{case_number}/security-check`

Looks up the current security check status of one case: received, in review, approved, or refused.

Duration: under a second.

Path parameters:

  - `case_number`: the case number the submission returned

Response (200):

```json
{
  "case_number": "CASE-000042",
  "status": "in review"
}
```

Failures and other results:

  - `check_refused`: HTTP 200 `{"status": "refused"}`, the consulate refused the security check (a business result, not an error).
  - `check_still_in_review`: HTTP 200 `{"status": "in review"}`, the check is still in review (a business result, not an error); register it with `for` to keep the check in review for that long.

### `POST /portal/cases/{case_number}/withdrawal`

Withdraws one consulate case.

Duration: under a few seconds.

Path parameters:

  - `case_number`: the case number the submission returned

Response (200):

```json
{
  "case_number": "CASE-000042",
  "status": "withdrawn"
}
```

## Notification service

Sends messages to our staff and to travelers.

### `POST /notifications/staff`

Sends one message to the agency staff.

Duration: under a second.

Request body fields:

  - `application_number` (required): string
  - `message` (required): string

Response (200):

```json
{
  "notification_id": "NOTE-000042"
}
```

### `POST /notifications/travelers`

Sends one message to a traveler.

Duration: under a second.

Request body fields:

  - `application_number` (required): string
  - `traveler` (required): string
  - `message` (required): string

Response (200):

```json
{
  "notification_id": "NOTE-000042"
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
| `portal` | `submit_application` | `refused` |
| `portal` | `check_status` | `check_refused`, `check_still_in_review` |

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
