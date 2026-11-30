# Photo print orders

One Dex Flow owns each order. It starts a RenderPhoto Step for every order line in one fan-out. Each Step gets its own retry budget. A Dex Join collects one success or exhausted-retry report per line. The packing Step waits for all reports, then completes with the packing summary if all renders succeeded. If any line fails, the packing Step fails the order after the other lines finish.

The controller accepts orders over local HTTP and reads order status through the Dex Client. Dex stores the terminal packing summary as the Flow output.

## Run locally

Use Node.js 22 or 24, a running Dex Server, and the provided render service from [SERVICES.md](SERVICES.md). Install the locked dependencies and build.

```sh
npm ci
npm run build
export DEX_SERVER_ADDRESS=127.0.0.1:8801
export PORT=3000
npm start
```

Set `DEX_TEST_SERVICES_URL` to the provided service base URL before starting. The controller binds to loopback. Set `DEX_SERVER_ADDRESS` and `PORT` to match your environment. The default BlobCache directory is `.local/blob-cache`. Set `DEX_BLOB_CACHE_DIR` for an independent cache when running multiple instances. The worker provides 201 execution slots, enough for a full order and its coordinator. Provide additional worker capacity for simultaneous large orders.

Run `npm run verify` with `dexcli` on PATH to analyze the Flow and build the TypeScript. The generated graph is in `.local/flows/print-order.json`.

## Controller

Submit an order with `POST /orders`. The controller accepts JSON bodies up to 1 MiB. A successful submission returns HTTP 202, the order number and Dex run ID, and a `Location` for reading the order. Submitting the same order again returns the existing run. A different payload for the same retained order number returns HTTP 409.

```sh
curl -fsS http://127.0.0.1:3000/orders \
  -H 'Content-Type: application/json' \
  -d '{"order_number":"ORD-9","photos":[{"photo_id":"P-17","print_size":"10x15","paper_type":"glossy"}]}'
```

Read an order with `GET /orders?order_number=ORD-9`.

```sh
curl -fsS --get http://127.0.0.1:3000/orders \
  --data-urlencode 'order_number=ORD-9'
```

The response includes the order number, run ID, and status. It reports `rendering` while the Flow is active. A successful order reports `ready` and includes the completed `packing_summary`. The example below shows its format.

```json
{
  "photo_count": 1,
  "photos": [
    {
      "photo_id": "P-17",
      "rendered_file": "renders/ORD-9/P-17-10x15-glossy.tiff"
    }
  ]
}
```

A failed order reports `failed` with an error. Orders remain readable for the Dex Server's configured closed-run retention period.

## Process assumptions

- Each line represents one requested print. A repeated photo ID is allowed, and the packing summary preserves the input line order.
- Each render has a one-hour Dex retry budget starting at its first attempt. Dex lets an attempt already scheduled under the budget finish. The HTTP deadline allows the service its documented five minutes plus transport margin.
- A repeated request with the same order and print specifications is assumed to produce the same business render result. A lost service response or Worker crash can repeat that line's request. Dex commits one report for that line and includes one result per line in the packing summary.
- If a render exhausts its budget, the order fails after the remaining branches report their outcomes. The order has no packing summary in that case.
