# Provided services: property management and key cards

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:62658`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

PostgreSQL is not provided in this test.

## Property management system

Issues registration numbers for the hotel's guest rooms.

- It answers within a few seconds.
- It accepts a reference chosen by the caller, so asking again with the same reference returns the same number.

### `POST /pms/registration-numbers`

Issues the registration number of one room.

Duration: within a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller; asking again with the same reference returns the same number
  - `hotel_code` (required): string
  - `room_number` (required): string

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "registration_number": "PMS-000042",
  "reference": "your-reference"
}
```

## Key-card system

Sets up a room's door lock and card encoder.

- Setting up the key-card system for a room takes several minutes.
- It accepts a reference chosen by the caller and treats repeated setups with the same reference as one setup.

### `POST /key-cards/room-setups`

Sets up key cards for one room and returns the result when the setup is done.

Duration: One key-card setup call answers within 8 minutes.

Request body fields:

  - `reference` (required): string chosen by the caller; repeated setups with the same reference are one setup
  - `hotel_code` (required): string
  - `room_number` (required): string

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "setup_id": "KEYS-000042",
  "lock_id": "LOCK-BER01-101",
  "encoder_profile": "standard-guest"
}
```

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
