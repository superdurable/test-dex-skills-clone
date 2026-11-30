# Provided services: consumption records and leak detection

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:61001`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Consumption service

Keeps each household's water consumption record.

- It accepts the meter ID and sequence number as a reference and ignores repeats.

### `POST /consumption/readings`

Adds one meter reading to the household's consumption record.

Duration: under a second.

Request body fields:

  - `reference` (required): string made of the meter ID and the sequence number; a repeat with the same reference is ignored
  - `meter_id` (required): string
  - `sequence` (required): integer, the reading's sequence number
  - `volume_liters` (required): number

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "entry_number": "CR-00000042",
  "reference": "your-reference"
}
```

## Leak detection service

Checks a meter reading for signs of a leak.

### `POST /leak-detection/checks`

Checks one reading for a leak.

Duration: under a second.

Request body fields:

  - `meter_id` (required): string
  - `sequence` (required): integer, the reading's sequence number
  - `volume_liters` (required): number

Response (200):

```json
{
  "meter_id": "M-1001",
  "sequence": 7,
  "leak_suspected": false
}
```

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
