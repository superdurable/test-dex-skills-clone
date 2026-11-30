# Provided services: travel assistant

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:62687`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

The language model is an OpenAI-compatible chat completions endpoint. Point an OpenAI-compatible client at the base URL `$DEX_TEST_SERVICES_URL/llm/v1`; no API key is checked.

## Language model

A scripted test language model behind an OpenAI-compatible chat completions API. It answers in text and may ask to call one of the travel tools.

- Two models are available: `fast` and `careful`. Pass the name in `model`.
- With `"stream": true` the answer arrives as server-sent events (`chat.completion.chunk` objects, then `data: [DONE]`), word by word.
- The reply depends only on the last message. When the last message is a tool result (role `tool`), the model answers in text and asks for no tool.
- Otherwise the first matching keyword in the last message, ignoring case, decides the reply: `summarize` returns a short summary text; `cancel` asks for `cancel_booking`; `book` asks for `book_flight`; `policy` asks for `read_travel_policy`; `flight` or `search` asks for `search_flights`. Any other message gets a short text answer.
- Tool calls use these names and arguments: `search_flights` {`origin`, `destination`, `date`}; `read_travel_policy` {`topic`}; `book_flight` {`flight_number`, `date`}; `cancel_booking` {`booking_number`}.

### `POST /llm/v1/chat/completions`

Creates one chat completion (OpenAI chat completions format).

Request body fields:

  - `model` (required): string, `fast` or `careful`
  - `messages` (required): array of chat messages (`system`, `user`, `assistant` with optional `tool_calls`, `tool` with `tool_call_id`)
  - `tools` (optional): array of function tool definitions
  - `stream` (optional): boolean; true streams server-sent events

Response (200):

```json
{
  "id": "chatcmpl-0123456789ab",
  "object": "chat.completion",
  "model": "fast",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": null,
        "tool_calls": [
          {
            "id": "call_0123456789",
            "type": "function",
            "function": {
              "name": "book_flight",
              "arguments": "{\"flight_number\": \"DX100\", \"date\": \"2026-12-14\"}"
            }
          }
        ]
      },
      "finish_reason": "tool_calls"
    }
  ]
}
```

## Flight search service

Searches flights between two airports on one date.

### `GET /flights/search`

Returns the flights that match.

Duration: under a few seconds.

Query parameters:

  - `origin` (required): string, airport code
  - `destination` (required): string, airport code
  - `date` (optional): string, YYYY-MM-DD

Response (200):

```json
{
  "flights": [
    {
      "flight_number": "DX100",
      "origin": "SFO",
      "destination": "JFK",
      "departs": "09:00",
      "cabin": "economy",
      "price_usd": 420
    }
  ]
}
```

## Travel policy service

Returns the company travel policy.

### `GET /travel-policy`

Returns the travel policy text for a topic.

Duration: under a few seconds.

Query parameters:

  - `topic` (optional): string, such as flights or hotels

Response (200):

```json
{
  "topic": "flights",
  "policy": "Economy class only. Flights under $600 need no manager sign-off. Book at least 7 days ahead when possible."
}
```

## Booking service

Books flights and cancels bookings. Booking charges the company card; cancelling credits it.

- It may time out after booking.
- It accepts a reference chosen by the caller and treats repeated calls with the same reference as one request.

### `POST /booking/bookings`

Books one flight, charges the company card, and returns the booking number.

Duration: under a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller; repeated calls with the same reference are one booking
  - `request_id` (optional): string, the ID of the approved tool request this booking carries out (shown in the company's card statement)
  - `employee` (optional): string, the employee who travels
  - `flight_number` (required): string
  - `date` (optional): string, YYYY-MM-DD

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "booking_number": "BK-000042",
  "reference": "your-reference",
  "flight_number": "DX100",
  "charged_usd": 420,
  "status": "booked"
}
```

Failures and other results:

  - `timeout_after_apply`: HTTP 504 `{"error": "gateway timeout"}`, the call times out after the service already applied it.

### `POST /booking/cancellations`

Cancels one booking, credits the company card, and returns the cancellation number.

Duration: under a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller; repeated calls with the same reference are one cancellation
  - `request_id` (optional): string, the ID of the approved tool request this cancellation carries out (shown in the company's card statement)
  - `employee` (optional): string, the employee who travels
  - `booking_number` (required): string

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "cancellation_number": "CX-000043",
  "reference": "your-reference",
  "booking_number": "BK-000042",
  "credited_usd": 420,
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
| `booking` | `book_flight` | `timeout_after_apply` |

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
