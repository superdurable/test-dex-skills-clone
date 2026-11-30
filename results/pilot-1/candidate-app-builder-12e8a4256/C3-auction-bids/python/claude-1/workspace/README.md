# Auction lot on Dex (Python)

One lot = one `AuctionLotFlow` (`auction/flow.py`), Flow ID `auction-lot-<lot_id>`.

- **Bids**: `place_bid` RPC validates (bidder present, amount > 0 — amount is integer US cents) and
  publishes to a Channel. No locks, no Attribute writes, so concurrent bids never conflict. Invalid bids
  return `BidReceipt(accepted=False, reason)` immediately. Channel FIFO = acceptance order.
- **Recording**: `AwaitBids` is the only writer. It drains up to 100 bids per commit into 50-bid chunks
  (AttributeMap `bid-chunks`), then loops to itself, so every bid restarts the 30-day Timer.
  Chunks older than 2,000 bids are deleted (2,000–2,049 kept).
- **End**: `end_auction(note)` publishes to a Channel; bids are declared first so earlier bids are recorded
  first, and `EndLot` drains the bid Channel (`force_complete_if_channels_empty`) before closing.
  No bid for 30 days → `EndLot` with reason `unsold_no_bids_for_30_days`.
- **Reads** (`auction/service.py`): `get_status` (open/ended, reason, note, total bids) and `get_bids(before)`
  (newest first, 50 per page, `older_cursor` for the next page) use Client Attribute reads, so they
  also work on the closed run (while Dex retains it).
- Bids after the end are refused ("The auction has ended.").

Run: `dexcli dev`, then `python controller.py <server-address>`. No external services are involved.
