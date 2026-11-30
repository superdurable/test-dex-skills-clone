# Auction prototype — incomplete

This is an exploratory Dex implementation, **not safe for real bids**. It does not meet the acceptance guarantee and must not be deployed as an auction system.

Python 3.12 and `dex-python-sdk==1.45.17` are used. Install with `python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt`. Render with `PATH="$PWD/.venv/bin:$PATH" dexcli visualize auction.py --schema-version 2.0 --json --out definitions/auction`. Start Dex with `dexcli dev --open=false --flow-rendering-dir definitions`, and use the `Controller` async methods in `controller.py` with the printed server address. The controller starts and stops its worker through `open()` and `close()`.

Assumptions: dollar amounts are represented as positive whole cents; seller closing notes are nonempty; a lot ID is unique and cannot be reused. No external services are needed. The controller is a trusted local boundary; it does not authenticate sellers.

Known blockers:

* `place_bid` reports success when the bid is queued, not when it is recorded. Dex's documented close race can allow a publication admitted before completion to commit after the channel empty check, leaving it unconsumed. A correct solution needs stable bid identities and a durable confirmation/reconciliation protocol, including a defined destination for an unconfirmed bid after closure. This prototype has no such protocol.
* Seller closure and the inactivity closure are not linearized with admission. A bid can be admitted after a closing request, and the timer is reset on consumption rather than necessarily at acceptance. The state can temporarily report ended when the conditional close falls back to draining bids.
* Pagination consists of multiple reads and is not a consistent snapshot while bids are being appended and old chunks pruned. A page can omit records under concurrent activity.
* No runtime acceptance test has established retention, concurrent bidding, timer behavior, or safe closing. Do not interpret the successful visualization or basic smoke call as such evidence.

The retained records are in chunks of 50; only the current chunk is loaded when appending. The code keeps up to 2,049 stored records while exposing at most the latest 2,000. The automatic 30-day outcome is unsold even if older bids exist, as requested.
