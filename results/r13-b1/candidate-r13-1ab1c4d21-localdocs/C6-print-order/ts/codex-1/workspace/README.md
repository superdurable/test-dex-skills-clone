# Photo print orders

Each order runs as one Dex Flow. It fans out one durable render Step per order line. Dex retries each photo independently for up to one hour from its first attempt. Each branch reports its outcome to a Dex Join, including when retries are exhausted. The join waits for all branches, then writes the packing summary and completes the Flow if every render succeeded. An exhausted photo makes the order failed once the remaining branches settle.

The order number identifies the order. Repeating an identical submission attaches to the retained run. A different submission for the same number is a conflict. Each list entry is a separate print, so repeated photo IDs are allowed, including for different print sizes or paper types. Results appear in submission order.

The render API gives each render a deterministic file name for the same order, photo, size, and paper. The workflow assumes rendering the same inputs again is safe. A worker failure or lost response can repeat that photo's call because the service documents no idempotency key. Dex commits one result per branch, so such a repeat adds no packing entry.

## Run locally

Use Node.js 24 and a running Dex Server. Install and build the application with `npm ci` and `npm run build`. `npm run check` also validates the Flow definition with `dexcli visualize`.

Set `DEX_TEST_SERVICES_URL` to the provided service base URL. Start the Worker and controller together:

```sh
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

The controller listens on loopback. `DEX_BLOB_CACHE_DIR` defaults to `.local/blob-cache`. The Worker opens 201 Dex task slots, enough for all 200 renders and the packing Step for a single maximum-size order. Provision at least 200 available render slots per simultaneously active maximum-size order to maintain the same latency under load.

## Controller

Submit an order. Rendering starts automatically.

```sh
curl -i -X POST http://127.0.0.1:3000/orders \
  -H 'Content-Type: application/json' \
  -d '{"order_number":"ORD-9","photos":[{"photo_id":"P-17","print_size":"10x15","paper_type":"glossy"}]}'
```

A successful submission returns HTTP 202 with the order number, Dex Flow ID and Run ID. Read the URL returned in the `Location` header, or look up an order by number:

```sh
curl -G http://127.0.0.1:3000/orders --data-urlencode 'order_number=ORD-9'
```

The response has the order number and a `status` of `rendering`, `ready`, or `failed`. Ready orders include `packing_summary` with `photo_count` and `results`, an array of `{photo_id, rendered_file}` objects. Failed orders include `failed_photo_ids`. The completed Dex Flow returns the same packing summary as its output. An unknown order returns HTTP 404.
