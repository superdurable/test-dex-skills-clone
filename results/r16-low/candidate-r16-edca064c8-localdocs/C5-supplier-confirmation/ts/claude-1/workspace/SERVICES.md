# Provided services: fulfilment

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:62043`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Fulfilment service

Takes over confirmed purchase orders so that the goods are received and processed.

### `POST /fulfilment/purchase-orders`

Hands one confirmed purchase order to fulfilment and returns the fulfilment number.

Duration: under a few seconds.

Request body fields:

  - `purchase_order_number` (required): string

Response (200):

```json
{
  "fulfilment_number": "FUL-000042",
  "purchase_order_number": "PO-1001"
}
```

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
