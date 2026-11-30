# Provided services: parking meters and treasury ledger

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:59694`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Parking meter system

Reports the money collected by the city's parking meters.

### `GET /meters/takings`

Returns the takings collected since the previous export of a sync agreement. Periods are keyed by export number.

Duration: under a second.

Query parameters:

  - `agreement_id` (required): string, the sync agreement
  - `export_number` (required): integer, the export whose period is summed (1 for the first export)

Response (200):

```json
{
  "agreement_id": "city-meters",
  "export_number": "12",
  "amount_cents": 1250000
}
```

## City treasury ledger

Books parking takings in the city treasury ledger.

- An export can take up to 2 hours.
- It accepts a reference chosen by the caller and treats repeated bookings with the same reference as one.
- It can reject a booking until the problem is fixed.

### `POST /ledger/bookings`

Books one export's takings and returns the ledger booking ID.

Duration: One booking call to the ledger answers within 2 hours.

Request body fields:

  - `reference` (required): string chosen by the caller; repeated bookings with the same reference are one booking
  - `agreement_id` (required): string
  - `export_number` (required): integer
  - `amount_cents` (required): integer

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "booking_id": "LEDGER-000042",
  "reference": "your-reference"
}
```

Failures and other results:

  - `rejected`: HTTP 422 `{"error": "booking rejected: account period closed"}`, the ledger rejected the booking; nothing was booked. It keeps rejecting until the problem is fixed.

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
| `ledger` | `book_takings` | `rejected` |

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
