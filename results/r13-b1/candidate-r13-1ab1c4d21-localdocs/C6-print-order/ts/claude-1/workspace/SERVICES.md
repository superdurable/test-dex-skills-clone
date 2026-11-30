# Provided services: render

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:62926`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Render service

Renders one photo of a print order at its print size on its paper type.

- A render takes a few minutes per photo.
- A render sometimes fails.

### `POST /render/photos`

Renders one photo and returns its render result when the render is done.

Duration: One render call answers within 5 minutes.

Request body fields:

  - `order_number` (required): string
  - `photo_id` (required): string
  - `print_size` (required): string
  - `paper_type` (required): string

Response (200):

```json
{
  "photo_id": "P-17",
  "rendered_file": "renders/ORD-9/P-17-10x15-glossy.tiff"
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
| `render` | `render_photo` | `unavailable` |

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
