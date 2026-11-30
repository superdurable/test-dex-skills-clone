# Warehouse transfers

Each transfer ID identifies one Dex Flow. The Flow checks source stock, then writes the dispatch note, removes source stock, writes the arrival note, and adds destination stock. The warehouse service owns stock and ledgers. Dex stores progress and schedules retries.

A forward stage has up to one hour. If a mutation keeps failing, recovery attempts its reversal first because the service may have applied it before timing out. Recovery then attempts each earlier reversal in reverse stage order. All reversals share one day. Recovery keeps retrying unconfirmed reversals, and the transfer stays `in_progress` during recovery. It ends as `failed` and lists any reversals still unconfirmed at the deadline. A stock lookup that stays unavailable fails the transfer without any warehouse writes. Insufficient stock produces `refused`.

Each stage and its reversal use distinct references derived from the transfer ID. Use a globally unique transfer ID for each new transfer and reuse it with the same fields if a start response is lost.

The stock check is a point-in-time read. The supplied warehouse API has no reservation or conditional removal, so the transfer assumes competing writers do not deplete the checked stock before removal. Recovery relies on the documented service behavior that an applied change precedes its timeout response. The API provides no ordering guarantee for a request that continues running after a transport timeout.

## Run locally

Requires Python 3.11+ and a compatible Dex server. Set `DEX_TEST_SERVICES_URL` to the supplied service URL in the worker's environment.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Set `DEX_SERVER_ADDRESS` to your Dex gRPC address. It defaults to `127.0.0.1:8801`. Start the worker in one terminal and run the controller commands in another.

```sh
.venv/bin/python controller.py worker
.venv/bin/python controller.py start --transfer-id transfer-123 --source WH-NORTH \
  --destination WH-SOUTH --product SKU-1 --quantity 5 --note "Weekly replenishment"
.venv/bin/python controller.py status transfer-123
```

The controller prints JSON. `start` returns a transfer ID and Dex run ID once Dex accepts the request. `status` reads committed progress and works after the transfer closes while Dex retains the run. Starting a transfer is the only user action. The worker runs the remaining stages automatically.

To validate the Flow graph, run `dexcli visualize transfer.py --json --out -`.
