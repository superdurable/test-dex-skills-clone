# Dex lot auction

One Dex Flow owns one auction ID. Start opens the lot. Bid and seller RPCs
publish to a durable FIFO Channel without acquiring locks. A bid is accepted
when its publish commits. A single Step drains the Channel in bounded batches,
assigns increasing sequence numbers, and writes each bid to its own AttributeMap
entry. The same commit deletes entries beyond the latest 2,000 and updates the
bid count. This is also the retry boundary.

A durable Timer uses 30 days from the start or latest bid activity. A seller
note seals admission when the consumer records it. Both closing paths use
Dex's atomic complete-if-empty decision, so every bid published before the
close is recorded. Work already in flight during seller close can still count.
At inactivity expiry, a bid that commits before the atomic empty check wins
the race and resets the Timer. The closing outcome is the Flow's terminal
output.

The controller is a trusted local CLI. Anyone with its access can act as the
seller. The auction ID identifies the lot. Bids are independent positive USD
amounts, and the seller's note records how a manual close happened. Idle
closure records `unsold`.

## Run locally

Use Python 3.11 or newer and a compatible `dexcli` installation. Install the
controller and its pinned dependencies with `uv sync --locked` or
`python -m pip install .` in an activated virtual environment.

In one terminal, start Dex on two unused ports. The supplied configuration
keeps ended auctions readable for 3,650 days after close.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .dex-auction-state \
  --server-log-folder .dex-auction-logs --zd-config dex-local.yaml \
  --open=false --connectors-mcp=false &
dex_pid=$!
printf 'Dex PID %s\n' "$dex_pid"
wait "$dex_pid"
```

Use different ports and a separate state directory if those ports are already
in use. Wait for Dex to print that it is ready. In a second terminal run
`DEX_SERVER_ADDRESS=127.0.0.1:18801 uv run --locked auction worker`. Keep
that Worker running so auctions continue processing and can close on their
timers. A replacement Worker can resume the same auctions. To stop a local
instance you started, signal its recorded PID.

In a third terminal, run the controller. Commands print JSON. If you installed
with pip, use `auction` directly in place of `uv run --locked auction`.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
uv run --locked auction start lot-42
uv run --locked auction bid lot-42 --bidder bidder-7 --amount 19.99
uv run --locked auction status lot-42
uv run --locked auction bids lot-42
uv run --locked auction end lot-42 --note 'Seller closed the lot.'
uv run --locked auction status lot-42
uv run --locked auction bids lot-42
```

Pass a page's `next_before` to `bids --before` for the next older page.
A null cursor means there are no older retained bids. If a bid arrives between
page requests, it does not shift the next page. Bids pruned in the meantime may
disappear. A bid acknowledgement is durable immediately. Its record appears in
the list once the Worker processes it.

Amounts are finite positive decimal strings in USD. Bidder IDs are trimmed and
limited to 1,024 UTF-8 bytes, amount inputs to 128 characters, and closing notes
to 4,096 UTF-8 bytes. These bounds keep the entire 2,000-bid window and a full
queue within Dex's default state budget. A closing note must contain text.
Reuse the same `--request-id` and payload to retry an uncertain bid or close
request while Dex retains the request ID. Dex keeps the most recent 1,000 by
default.

Run `dexcli visualize auction/process.py --json --out -` to check the Flow
graph.
