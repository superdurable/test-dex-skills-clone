# Auction

One `AuctionFlow` owns one lot. Its ID is the auction ID. `AuctionController` starts it, submits bids and seller closes, and reads state and pages. No external services or UI are used. Amounts are integer US cents; for example, 1250 means $12.50.

Install Python 3.10+ and the pinned released SDK in a virtual environment:

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
dexcli dev -open=false -connectors-mcp=false
```

In another terminal, set `DEX_SERVER` to the address printed by `dexcli dev` (default `127.0.0.1:8801`), then run `python controller.py` for a short demonstration or `python test_auction.py` for the integration checks. The checks create uniquely named lots on that server. Use persistent, crash-safe Dex Server storage for real accepted bids; the Worker's blob cache is disposable. Retain completed runs for as long as their auction state must be readable.

The controller methods `start`, `bid`, `close`, `state`, and `bids` are the application boundary. Give each logical start or mutation a unique, stable request ID; retry an uncertain operation using the identical ID and input. A transport timeout or unavailable service means the outcome is unknown, not a refusal. Do not treat a subsequent ended response as proof that an earlier timed-out bid failed. Request IDs must not be reused for different actions. Authentication and authorization are outside this minimal controller.

## Model and tradeoffs

- Each accepted bid is committed in the same locked RPC as its sequence and inactivity reset. Lock conflicts are retried by the controller rather than presented as refusals; other service errors are surfaced. A seller close and a bid use the same lock, establishing their order. Closing preserves committed bids. Inactivity closes as `unsold_inactivity`, including when there were earlier bids, as requested; seller close records `seller_closed` and its note.
- The durable timer starts from auction creation or the last accepted bid. The timer and writes share the state lock. The Worker clock determines the deadline; deploy Workers with synchronized clocks. Delivery can be delayed when the Worker or Server is unavailable; actions check the deadline before accepting. A skipped timer is treated as fired and ends the lot.
- State holds only the latest 2,000 bids, in acceptance order. The total sequence remains monotonic. A page returns up to 50 descending by sequence, with `next_before` as an exclusive cursor; 0 means the first page or no further page. New bids do not shift an existing cursor, but older bids can age out between requests. Dex history is bounded to about 10,000 events independently of the 2,000-bid application window.
- The bounded list is rewritten on each accepted bid. This is straightforward and preserves atomic ordering but serializes writes and incurs increasing payload and storage costs up to the 2,000-bid limit. Test the required peak throughput and server payload limits with representative bidder names before production. Extremely high contention may require a different storage design. The integration test covers 120 concurrent bids; it does not establish capacity for hundreds of thousands of bids or test crash recovery.
- Open runs depend on the stable Flow, Step, RPC, and Attribute names and payload shapes. Python Dex flows do not provide Go's Dex Web presentation metadata.
