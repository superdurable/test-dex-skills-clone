# Provided services: OCR and color correction

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:53316`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## OCR service

Recognizes the text of the scanned pages in one box.

- A box takes 5 to 20 minutes.
- It requires a 1-minute pause between two boxes from the same customer.
- It accepts a reference chosen by the caller and ignores a repeated request with the same reference.

### `POST /ocr/boxes`

Recognizes the text of every page in one box and answers when the box is done.

Duration: A box takes 5 to 20 minutes for either kind.

Request body fields:

  - `reference` (required): string chosen by the caller; a repeated request with the same reference returns the original result
  - `collection_id` (required): string
  - `box_number` (required): integer

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "job_number": "OCR-000042",
  "collection_id": "C-17",
  "box_number": 3,
  "pages_recognized": 300
}
```

## Color correction service

Cleans up the images of the scanned pages in one box.

- A box takes 5 to 20 minutes.
- It requires a 1-minute pause between two boxes from the same customer.
- It accepts a reference chosen by the caller and ignores a repeated request with the same reference.

### `POST /color-correction/boxes`

Cleans up the images of every page in one box and answers when the box is done.

Duration: A box takes 5 to 20 minutes for either kind.

Request body fields:

  - `reference` (required): string chosen by the caller; a repeated request with the same reference returns the original result
  - `collection_id` (required): string
  - `box_number` (required): integer

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "job_number": "CC-000042",
  "collection_id": "C-17",
  "box_number": 3,
  "pages_cleaned": 300
}
```

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
