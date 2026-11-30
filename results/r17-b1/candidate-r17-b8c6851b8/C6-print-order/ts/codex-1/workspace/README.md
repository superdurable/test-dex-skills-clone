# Photo print orders

One order owns one Dex Flow. The first Step fans out a separate render Step for each photo entry. Every render has its own retry policy and reports one success or exhausted failure to a durable Join. The Join waits for every branch. Its final Step writes the ready state and returns the packing summary as the Flow output in the same decision. If any photo exhausts its retries, the final Step records a failed order with the failed entries.

The order number identifies the order. Identical submissions reuse the same retained run. The position of each entry identifies it within the order, so repeated photo IDs can represent different prints. The summary follows submission order.

## Run locally

Use Node.js 22 or 24 and a running Dex Server. This project pins the released
`@superdurable/dex` SDK in `package-lock.json`. The render service must be
reachable at `DEX_TEST_SERVICES_URL`.

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

The server address and port shown above are the defaults. The controller binds
to loopback and starts its Dex Worker before accepting orders. It assumes a
trusted local caller. The Worker opens 201 Step slots, enough for all 200
renders and the join coordinator for one maximum-size order. Overlapping
orders share Worker capacity. The default blob cache directory is
`.local/blob-cache`, configurable through `DEX_BLOB_CACHE_DIR`.

For a new local Dex instance, choose unused ports and a separate state
directory. The following example uses ports 8811 and 8812.

```sh
dexcli dev --dex-port 8811 --web-port 8812 --zd-data-dir "$PWD/.local/dex" --open=false
```

Start the controller with `DEX_SERVER_ADDRESS=127.0.0.1:8811` for that instance.
Run `npm run check` to generate and validate the Flow Definition Graph with
`dexcli` and compile the TypeScript.

## Controller

Submit an order. HTTP 202 returns the order number and its Dex Flow and Run
IDs. Resubmitting the same order number and photo entries in the same order
returns the same retained run. Changing the submission for a retained order
number returns HTTP 409.

```sh
curl -fsS http://127.0.0.1:3000/orders \
  -H 'Content-Type: application/json' -d '{
    "order_number": "ORD-9",
    "photos": [
      {"photo_id":"P-17","print_size":"10x15","paper_type":"glossy"}
    ]
  }'
```

Read the order at any point during Dex run retention.

```sh
curl -fsS --get http://127.0.0.1:3000/orders \
  --data-urlencode 'order_number=ORD-9'
```

The response contains `order_number` and one of these statuses.

| Status | Additional fields |
| --- | --- |
| `rendering` | |
| `ready` | `packing_summary` with `photo_count` and an ordered `photos` array of the returned `photo_id` and `rendered_file` values |
| `failed` | `failed_photos` with the one-based `position` and `photo_id` for each exhausted render, when available |

## Retry semantics

Each photo has a one-hour Dex retry scheduling budget beginning with its first
attempt. Dex lets a dispatched attempt finish even if the hour elapses while
it is queued or running. Each HTTP call has a 305-second deadline, and its Dex
attempt and heartbeat deadlines are 330 seconds. If a render gives up, the
other renders still settle before the order finishes as failed.

A lost response or Worker interruption can repeat the affected photo's
provider call. The service contract has no idempotency or result lookup
operation. The application assumes repeating the same render request is safe
for the resulting file. Each branch contributes at most one committed result
to the packing summary.
