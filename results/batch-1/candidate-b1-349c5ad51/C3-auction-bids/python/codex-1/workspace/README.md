# Auction prototype

This is an **incomplete prototype**, not a production implementation of the requested contract. It uses the released `dex-python-sdk==1.45.16` and Python 3.11+. No external services or UI are used. `AuctionController` starts a Worker and offers `start`, `bid`, `end`, `state`, `bids`, and `close`; bid amounts are integer US cents. Start a Dex server first, e.g. `dexcli dev --open=false --flow-rendering-dir definitions`, then use the controller from Python and call `close()` in a `finally` block.

The Flow uses a durable FIFO channel and a single writer. It stores pages of 50 bids in an AttributeMap, discarding complete old pages to stay at or below 2,000 records; consequently fewer than 2,000 may remain. The returned token identifies an older immutable chunk. The first page can contain fewer than 50 records. A caller must handle an expired token if retention advances between requests. Empty closing notes are allowed.

Known contract gaps that must be fixed before use:

* The seller-close RPC queues a request; a later bid may still be accepted while the close request is being processed. The status can report `seller_closed` while accepted bids are draining. The close call does not provide a linearized auction-end boundary.
* The inactivity timer is restarted after the consumer records a bid, not at the exact instant its RPC commits. A delayed worker or backlog therefore extends the 30-day period. A timer race can also expose a transient `unsold` status before the queued bid is processed.
* Chunk pagination returns an incomplete first page when the current chunk is partial; it does not fill the page from the previous chunk.
* A timed-out bid RPC has an unknown result, and no per-bid idempotency key is implemented. Blind retries can create duplicates. Server loss/restarts, timeout, retention and closure races have not been verified.

The Flow and controller are intentionally left visible for review; do not rely on them for real auctions until these gaps are resolved and tested against Dex.
