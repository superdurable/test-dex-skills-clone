# Provided services: scoring

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:52688`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Scoring service

Scores one scanned exam answer sheet.

- Scoring one sheet takes from a minute to an hour.

### `POST /scoring/scores`

Scores one answer sheet and returns its score when scoring is done.

Duration: One scoring call answers within an hour.

Request body fields:

  - `grading_number` (optional): string, the number of the grading job that makes this request
  - `sheet_id` (required): string
  - `candidate_number` (required): string

Response (200):

```json
{
  "sheet_id": "SH-1001",
  "score": 42
}
```

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
