# Provided services: home visits

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:49748`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Home visit service

Books home visits for adoption applications, sends a visitor to the applicant's home, and reports whether the visit passed.

- A visit can take up to 3 weeks and ends with pass or fail.
- The visit service books a visit for a visit number and accepts a reference chosen by the caller for that booking, so a repeated booking with the same reference books it once; while the visit is scheduled, a booking with another reference joins it, and after it is done or cancelled, a booking with a new reference books it again.
- Asked for the visit's status by its visit number, it answers scheduled until the visit is done, then pass or fail.
- Cancelling a scheduled visit there means no visitor is sent, and its status is then cancelled; a cancellation that arrives before the booking cancels that booking as soon as it arrives; cancelling a visit that is already done changes nothing.
- Each of these calls answers within a few seconds.

### `POST /visits/home-visits`

Books one home visit for an adoption application and answers with its status.

Duration: Each of these calls answers within a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller for this booking; a repeated booking with the same reference books it once
  - `visit_number` (required): string, the visit number
  - `application_number` (optional): string
  - `applicant` (optional): string
  - `animal` (optional): string

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "visit_number": "your-visit-number",
  "status": "scheduled"
}
```

Failures and other results:

  - `visit_fails`: the call answers as usual, and the job it starts ends with `{"status": "fail"}`. Use it to try a failed visit.

### `GET /visits/home-visits/{visit_number}`

Looks up the status of a visit number's latest booking: `scheduled` until the visit is done, then `pass` or `fail`; `cancelled` after a cancellation.

Duration: Each of these calls answers within a few seconds.

Path parameters:

  - `visit_number`: the visit number the visit was booked for

Response (200):

```json
{
  "visit_number": "your-visit-number",
  "status": "scheduled"
}
```

### `POST /visits/home-visits/{visit_number}/cancellation`

Cancels the visit number's scheduled visit, so no visitor is sent, and answers with its status. A cancellation before the booking arrives cancels that booking on arrival; a visit that is already done keeps its status.

Duration: Each of these calls answers within a few seconds.

Path parameters:

  - `visit_number`: the visit number the visit was booked for

Response (200):

```json
{
  "visit_number": "your-visit-number",
  "status": "cancelled"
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
| `visits` | `book_visit` | `visit_fails` |

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
