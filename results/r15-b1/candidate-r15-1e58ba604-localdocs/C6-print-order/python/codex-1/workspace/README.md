# Photo print orders

A `PrintOrderFlow` owns one order. Its first Step forks one durable render
Step per photo line and one packing Step. A render Step calls the provided HTTP
service, and Dex retries that Step independently. Each branch commits one Join
result. The packing Step waits for every branch, checks the result positions,
and stores and returns the summary in order-line order. If a render exhausts
its retries, its recovery Step reports the failed line. The other renders
finish independently, then the order fails with those lines recorded.

The controller accepts orders and reads order state from Dex. Order numbers
identify orders. A repeated submission of the same order returns its existing
run while Dex retains it. A different submission for that number is a conflict.
Repeated photo IDs are allowed. Each input line is a separate print.

Dex uses a one-hour retry scheduling budget per photo. A scheduled attempt can
finish after that window. The render API supplies no separate idempotency
operation. If an attempt loses its response after the provider rendered the
photo, Dex may call the provider again with the same order, photo, size, and
paper. Only the committed result for that line contributes to the summary.

## Run locally

Requires Python 3.11 or newer, a running Dex Server, and the render service
specified in [SERVICES.md](SERVICES.md). From this directory:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Set `DEX_SERVER_ADDRESS` to the server's gRPC address, or pass
`--dex-address HOST:PORT` before the subcommand. The default is
`127.0.0.1:8801`. Set `DEX_TEST_SERVICES_URL` in the Worker environment
to the provided service's base URL. Start the Worker in one terminal and leave
it running:

```sh
.venv/bin/python controller.py worker
```

Save an order as `order.json`, for example:

```json
{
  "order_number": "ORD-9",
  "photos": [
    {"photo_id": "P-17", "print_size": "10x15", "paper_type": "glossy"}
  ]
}
```

In another terminal, submit and check the order:

```sh
.venv/bin/python controller.py submit order.json
.venv/bin/python controller.py status ORD-9
```

`submit` returns the accepted order number, Flow ID, and Run ID. `status`
returns `rendering` while the run is open, `ready` with `packing_summary`
after success, or `failed` with the failed line numbers after render retry
exhaustion. Status reads work while the Worker is offline. Each Worker has
201 Step slots, enough for a 200-photo order and its packing Step. Deploy
additional Workers if many large orders must run concurrently.

## Validate the source

```sh
.venv/bin/python -m py_compile print_order.py controller.py
dexcli visualize print_order.py --json --python .venv/bin/python --out -
```
