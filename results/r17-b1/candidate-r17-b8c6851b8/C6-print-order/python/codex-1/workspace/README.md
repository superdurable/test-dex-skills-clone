# Photo print orders

A Dex Flow owns each order. It starts one render Step per photo line and
uses a durable Join to wait for every branch. A photo's render and retries
are independent of the other branches. The final Step commits the packing
summary and returns it as the Flow output.

The order number identifies one submission. Repeating the same submission
returns the existing run. Reusing the number with different photo lines
is a conflict. Repeated photo IDs are allowed and each submitted line has
one result, in submission order.

A photo that exhausts its retries reports its failure to the Join so the
remaining photos can finish. The order then closes as failed without a
packing summary. The one-hour Dex retry budget governs retry scheduling.
An already scheduled attempt may finish beyond the budget.

The render API describes a 503 as having no effect. For ambiguous outcomes
such as a dropped response, the application assumes that repeating the
same render request is safe. The service contract provides no idempotency
key or render lookup. The packing summary has one committed result per
photo line even if a render request had to be repeated.

## Run

Use Python 3.11 or later and a compatible Dex server. The local verification
used `dexcli` 1.48.1. Run `python -m pip install .` from the project directory.

Set `DEX_SERVER_ADDRESS` to the Dex gRPC address in both terminals. It
defaults to `127.0.0.1:8801`. Set `DEX_TEST_SERVICES_URL` to the provided
services base URL in the worker terminal.

```sh
photo-print worker
```

The worker opens 200 Dex task slots and allows 200 concurrent HTTP calls so
a full order can render in parallel. Use a Dex server that allows at least
200 slots per worker. For simultaneous full orders, provision additional
workers. State lives in Dex. The SDK cache defaults to `.photo-print-cache`
and can be relocated with `PHOTO_PRINT_CACHE_DIR`.

In the other terminal, save an order as `order.json`.

```json
{
  "order_number": "ORD-9",
  "photos": [
    {"photo_id": "P-17", "print_size": "10x15", "paper_type": "glossy"}
  ]
}
```

```sh
photo-print start order.json
photo-print status ORD-9
```

`start` returns the order number and Dex Flow and run IDs. `status` returns
`rendering` while the order is in progress, `ready` with the packing summary
on completion, or `failed` if the order could not be completed. A packing
summary includes `order_number`, `photo_count`, and `render_results`, with
`photo_id` and `rendered_file` for each result.

To check the Flow definition from source, run
`dexcli visualize photo_print_shop/flow.py --json --out -`.
