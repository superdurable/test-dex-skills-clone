# Auction process

Python 3.11+; install with `python -m venv .venv && .venv/bin/pip install -r requirements.txt`. Start `dexcli dev --open=false` in a separate terminal, then use `Application` from `controller.py` in an asyncio program. The address defaults to `127.0.0.1:8801`; use the address printed by `dexcli dev` if different. Keep the application context running to provide the Worker. No external services are called.

```python
import asyncio
from controller import Application

async def main():
    async with Application() as auction:
        await auction.start('lot-42', 'start-lot-42')
        print(await auction.bid('lot-42', 'alice', 12500, 'bid-unique-id'))
        print(await auction.bids('lot-42'))
        await auction.close('lot-42', 'Seller closed the auction', 'close-unique-id')
        print(await auction.state('lot-42'))

asyncio.run(main())
```

Amounts are integer cents; $125.00 is `12500`. Use a unique request ID for each logical action and reuse it on retries, including after a timeout with an unknown outcome. A successful bid result means Dex durably committed it to the queue; recording it into pages happens asynchronously. Likewise, close queues the request and the state becomes ended after the queue drains. A bid that races closing and commits before the atomic close counts. A call after closure raises a Dex not-active error. Reads can temporarily lag accepted bids. `bids` returns up to 50 newest-first entries and a `next_before` cursor; pass that cursor unchanged to fetch older entries. A cursor that has expired as the retention window advances is rejected. Only the latest 2,000 bids are visible; an additional partial chunk of at most 49 old bids can remain until it is fully expired.

One Flow owns each lot. Bid and close RPCs validate and publish to a single durable FIFO; one Step consumes bounded batches, writes 50-bid chunks, and loops. The seller close intent persists while the queue drains. An atomic complete-if-empty prevents a successful concurrent publication from being discarded. A 30-day durable Timer races the queue, and a bid restarts it. State and the bounded AttributeMap are stored in Dex. Pages read one snapshot through a query RPC. No other writer or external side effect exists. The layout, primitive names and chunk size are persisted schema and must stay compatible with open runs.

**Timing limitation:** the inactivity Timer is rearmed when the worker processes a bid, not at its admission commit. A delayed or unavailable worker can therefore end the lot later than 30 days after the last accepted bid. The implementation does not meet an exact admission-time deadline under worker delays; it must not be relied on for that guarantee without an admission-time durable timestamp/deadline design supported by the deployed Dex version. It also does not reserve acceptance exclusively for the period before the seller requests closure: bids committed while the close is draining still count, until the atomic end.
