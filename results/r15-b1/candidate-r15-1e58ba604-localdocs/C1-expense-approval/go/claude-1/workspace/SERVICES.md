# Provided services: payroll

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:61063`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Payroll service

Reimburses approved expense claims to employees.

- It can time out after it has already paid.
- It can be down for hours at a time.
- It accepts a reference chosen by the caller and treats repeated calls with the same reference as one payment.

### `POST /payroll/payments`

Pays one reimbursement and returns the payroll payment number.

Duration: under a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller; repeated calls with the same reference are one payment
  - `claim_number` (required): string
  - `employee` (required): string
  - `amount_usd` (required): number

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "payment_number": "PAY-000042",
  "reference": "your-reference"
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.
  - `timeout_after_apply`: HTTP 504 `{"error": "gateway timeout"}`, the call times out after the service already applied it.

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
| `payroll` | `pay` | `unavailable`, `timeout_after_apply` |

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
