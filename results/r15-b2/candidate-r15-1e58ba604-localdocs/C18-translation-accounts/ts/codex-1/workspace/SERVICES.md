# Provided services: translation vendor

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:59482`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Translation vendor service

Translates one customer document under one of our vendor accounts.

- A translation can take hours.
- It accepts a reference chosen by the caller and treats repeats with the same reference as one translation.

### `POST /vendor/translations`

Translates one document under the given vendor account and returns when the translation is done, with the vendor's job ID.

Duration: One translation call to the vendor service answers within 6 hours.

Request body fields:

  - `idempotency_key` (required): string chosen by the caller as the reference; repeats with the same reference are one translation
  - `account` (required): string, the vendor account the document is translated under
  - `submission_number` (required): string, the submission number the customer got for this document
  - `customer_id` (required): string
  - `document_name` (required): string
  - `target_language` (required): string

A repeated call with the same `idempotency_key` returns the original result and is not applied again.

Response (200):

```json
{
  "vendor_job_id": "VJ-000042",
  "submission_number": "S-1001",
  "target_language": "de",
  "status": "translated"
}
```

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
