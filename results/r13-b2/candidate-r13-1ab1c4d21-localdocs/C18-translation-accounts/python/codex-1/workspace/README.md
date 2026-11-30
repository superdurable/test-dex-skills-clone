# Document translation

The controller starts a durable `Translation` Flow and returns a submission
number as soon as Dex accepts it. The submission and translation numbers use
the same unique suffix. A SHA-256 hash of the customer ID selects one of four
accounts, `account-1` through `account-4`. Keep these IDs and the routing
function stable so customers retain access to their glossaries.

Each vendor account has an independent `VendorAccount` Flow with a FIFO
waiting list and a set of reserved translation slots. The account commits
admission, promotion, slot release, and intake close under the same lock.
A full or closing account refuses offers. Each translation Flow retains its
request and reoffers on a durable timer until it receives authorization.

Close clears the waiting list and prevents new slot reservations. A reservation
counts as running from the account's commit, including the handoff to the
translation Worker. Reserved jobs finish before the account Flow closes. Any
offer after shutdown, including an automatic reoffer, can open a fresh intake.

Stop removes a waiting job. When a vendor call is already running, stop records
the request and holds the slot until the call settles. The vendor API has no
cancel operation. Retrying a failed or stopped translation keeps its translation
number, account, and vendor reference. Every attempt for a submission uses the
same vendor reference. An ambiguous failure that exhausts retries holds the slot
for an additional six-hour safety window.

## Run locally

Use Python 3.11 or newer and an installed `dexcli`.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Set `DEX_ADDRESS` to your Dex Server (gRPC host and port). If you need a fresh
local server, start the command below in its own terminal. Choose free ports
and keep the same state directory on restart.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --open=false --connectors-mcp=false \
  --zd-data-dir "$PWD/.dex/server" --server-log-folder "$PWD/.dex/logs"
```

In a second terminal, set `DEX_ADDRESS=127.0.0.1:18801` for that example and
export the provided `DEX_TEST_SERVICES_URL`. Start the Worker and leave it
running while using the controller in another terminal.

```sh
.venv/bin/python controller.py worker
```

## Controller commands

Use the same `DEX_ADDRESS` for every controller command. Commands return JSON.

```sh
.venv/bin/python controller.py submit customer-42 agreement.pdf de
.venv/bin/python controller.py status "$translation_number"
.venv/bin/python controller.py stop "$translation_number"
.venv/bin/python controller.py retry "$translation_number"
.venv/bin/python controller.py accounts
.venv/bin/python controller.py account account-1
.venv/bin/python controller.py close account-1
```

Set `translation_number` to the number from `submit`. The `status`, `stop`,
and `retry` commands also accept the corresponding submission number. If a
submit response is interrupted, repeat the same fields with
`--submission-number S-<suffix>` to reuse that submission. Operators can retry
a stopped or failed translation once it has settled.

To validate the source graphs with the local CLI:

```sh
dexcli visualize translation.py --flow Translation --json --out -
dexcli visualize account.py --flow VendorAccount --json --out -
```
