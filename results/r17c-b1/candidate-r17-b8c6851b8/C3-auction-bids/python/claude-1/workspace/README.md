# Lot auction on Dex (Python, `dex-python-sdk==1.45.18`)

Install: `pip install .` (declares `dex-python-sdk`). Run: `python controller.py --address HOST:PORT worker`
then `start | bid | end | status | bids` (see `controller.py`; `AuctionController` is importable too).

## Design
- Flow ID = lot ID. `LotAuctionFlow` has one Step, `RecordBids`, and two RPCs.
- `place_bid` (no lock): validates (bidder non-blank, amount a positive finite decimal), refuses with a reason
  (returned as `BidReceipt(accepted=False, reason)`), else publishes to a Channel. Publishing never conflicts, so
  concurrent valid bids are never refused for contention. The controller retries transient capacity/lock errors
  with one stable request ID per bid (no double recording).
- `RecordBids` drains the Channel in order (up to 500 per commit), numbering bids 1,2,3… (acceptance order), and races
  a fresh 30-day Timer against the Channel each loop, so every bid restarts the 30 days. Timer win => ended as
  `unsold_no_bids_30_days`.
- `end_auction(note)` (locks the status Attribute): ends as `ended_by_seller` with the note. Bids already accepted
  but still queued are still recorded afterwards.
- History: 50-bid chunks in an AttributeMap; chunks older than the newest 2,000 bids are deleted.
- Reads (no Worker): `get_state` (status open/ended, how_ended, closing_note, ended_at, total_bids) and
  `get_bids(before=None)` newest-first, 50 per page; pass `next_before` for the next older page.

## Assumptions
- Amounts are decimal dollar strings kept exactly as given (no cent rounding). Bidder names are trimmed.
- Paging uses a sequence cursor (`before`), stable while new bids arrive, rather than a page number.
- An ended lot stays a *running* Flow in "ended" status (Step keeps draining late-accepted bids) rather than a closed
  run, because closed runs are purged after 7 days by default and the lot must stay readable.
- "Ended" has two reasons only; there is no "sold"/winner concept in the requirements, so none is computed.
- A bid whose RPC snapshot saw the lot open at the instant it ended is still recorded (it was acknowledged).
- Under extreme bursts (>1000 queued bids) a publish is refused with RESOURCE_EXHAUSTED; the controller retries it.
- Verified locally against an isolated `dexcli dev` (concurrent bids, paging, trimming to 2,000, seller end,
  idle timeout via SkipTimer). The real 30-day wait was not run. `dexcli visualize` and Dex Web metadata were not added.
