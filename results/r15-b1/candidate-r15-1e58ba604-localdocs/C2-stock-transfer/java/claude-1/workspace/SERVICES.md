# Provided services: warehouse system

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:64564`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Warehouse system

Keeps each warehouse's stock and ledger.

- The warehouse system is sometimes unavailable.
- It can time out after it has already applied a change.
- Every warehouse operation accepts a reference chosen by the caller and treats repeated calls with the same reference as one operation.
- A reversal names the reference of the operation it reverses. Reversing an operation that was never applied changes nothing.

### `GET /warehouse/stock`

Returns how many units of a product a warehouse holds.

Duration: under a few seconds.

Query parameters:

  - `warehouse` (required): string
  - `product` (required): string

Response (200):

```json
{
  "warehouse": "WH-NORTH",
  "product": "SKU-1",
  "units": 500
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.

### `POST /warehouse/ledger-notes`

Writes a dispatch or arrival note in a warehouse's ledger and returns the note number.

Duration: under a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller; repeated calls with the same reference are one operation
  - `transfer_id` (required): string, the transfer the note belongs to
  - `warehouse` (required): string
  - `note_type` (required): "dispatch" or "arrival"
  - `product` (required): string
  - `quantity` (required): integer
  - `note` (optional): string, free text

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "note_number": "NOTE-000042",
  "reference": "your-reference"
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.
  - `timeout_after_apply`: HTTP 504 `{"error": "gateway timeout"}`, the call times out after the service already applied it.

### `POST /warehouse/stock/removals`

Removes units of a product from a warehouse's stock and returns the movement number.

Duration: under a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller; repeated calls with the same reference are one operation
  - `transfer_id` (required): string, the transfer the change belongs to
  - `warehouse` (required): string
  - `product` (required): string
  - `quantity` (required): integer

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "movement_number": "MOV-000042",
  "reference": "your-reference"
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.
  - `timeout_after_apply`: HTTP 504 `{"error": "gateway timeout"}`, the call times out after the service already applied it.

### `POST /warehouse/stock/additions`

Adds units of a product to a warehouse's stock and returns the movement number.

Duration: under a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller; repeated calls with the same reference are one operation
  - `transfer_id` (required): string, the transfer the change belongs to
  - `warehouse` (required): string
  - `product` (required): string
  - `quantity` (required): integer

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "movement_number": "MOV-000043",
  "reference": "your-reference"
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.
  - `timeout_after_apply`: HTTP 504 `{"error": "gateway timeout"}`, the call times out after the service already applied it.

### `POST /warehouse/reversals`

Reverses one earlier ledger note or stock change, so the ledger or stock is as it was before that operation.

Duration: under a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller for this reversal; repeated calls with the same reference are one operation
  - `original_reference` (required): string, the reference of the operation to reverse
  - `transfer_id` (required): string, the transfer the reversal belongs to

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "reversal_number": "REV-000044",
  "reference": "your-reversal-reference",
  "original_reference": "the-reversed-operation-reference"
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
| `warehouse` | `get_stock` | `unavailable` |
| `warehouse` | `write_ledger_note` | `unavailable`, `timeout_after_apply` |
| `warehouse` | `remove_units` | `unavailable`, `timeout_after_apply` |
| `warehouse` | `add_units` | `unavailable`, `timeout_after_apply` |
| `warehouse` | `reverse_operation` | `unavailable`, `timeout_after_apply` |

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
