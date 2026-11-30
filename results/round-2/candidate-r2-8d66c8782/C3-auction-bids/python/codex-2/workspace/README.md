# Auction Flow

Python 3.12 and `dex-python-sdk==1.45.17`. Amounts are positive integer US cents. One Flow owns each auction, with one FIFO Channel for bids and seller-close commands. A single Step consumes up to 50 commands per commit, assigns sequences, and maintains at most 2,000 recorded bids in chunks of 50. Inactivity races the command Channel against a durable 30-day Timer. A seller close or inactivity uses Dex's atomic channel-empty completion to drain accepted commands before the Flow closes. No external services are used.

## Run

```sh
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -r requirements.txt
PATH="$PWD/.venv/bin:$PATH" dexcli visualize auction.py --schema-version 2.0 --json --out definitions/auction
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir "$PWD/definitions" --zd-data-dir "$PWD/.dex-data"
```

Use the printed Dex Server address in another Python process. The controller owns a worker and must stay alive while operations are performed:

```python
from controller import AuctionController
c = AuctionController("127.0.0.1:8801")
try:
    c.start("auction-123")
    print(c.bid("auction-123", "bidder-1", 1250, "bid-request-1"))
    print(c.state("auction-123"))
    page, before = c.bids("auction-123")
    if before is not None:
        older, before = c.bids("auction-123", before)
    print(c.close_auction("auction-123", "Thanks", "close-request-1"))
finally:
    c.shutdown()
```

Use a unique request ID per logical bid or close, and reuse it only for retries of that same request. Successful admission means the command is durably queued; processing and visibility in the recorded bid list are asynchronous. A transport failure has an unknown outcome; retry with the same request ID. Calls to an already closed Flow raise a Dex error. The server's configured persistence and durability are necessary for the durability guarantee; don't use relaxed storage.

## Known limitations

This is a prototype, not a complete implementation of the requested contract. The seller-close acknowledgment queues the close; bids can still be admitted before the Flow actually completes, and the drain preserves them. State can transiently say ended during that drain. The inactivity Timer restarts when the consumer processes a bid, so worker or queue delays can extend the 30-day period beyond the time the bid was accepted. Pagination reads the state and chunks in separate requests, so concurrent retention can cause an incomplete page. These cases need a stronger admission/closure and consistent-read design before production. Runtime verification covered concurrent submissions and seller closure, but not the 2,000-bid retention boundary, worker replacement, or the inactivity deadline. 
