# Auction prototype

This is an incomplete prototype, not a production-ready auction. It uses the released Rust `dex-sdk` 1.45.7 and one Flow per lot. The start input is `None`; `Track` consumes the FIFO bid channel and races it with seller closure and a 30-day durable timer. Bid values use integer US cents. Completed pages are stored as chunks of 50, and the controller uses an exclusive sequence cursor. `Finish` attempts atomic completion only when the bid channel is empty.

Build with `cargo check` or `cargo build`. Set `DEX_SERVER` to a compatible Dex Server address. Run `cargo run -- worker` continuously, then use `cargo run -- start LOT REQUEST_ID`, `cargo run -- bid LOT BIDDER CENTS`, `cargo run -- close LOT NOTE`, `cargo run -- status LOT`, or `cargo run -- bids LOT [BEFORE_CURSOR]`. The Worker must remain running for the Flow to process events. There are no external service integrations.

Known blockers before use:

* Runtime behavior has not been tested against a Dex Server. In particular, acceptance/closure races and timer behavior require real-server tests.
* `OUTCOME` can be written by a failed completion attempt whose channel-empty fallback resumes processing. It must not be treated as a final status until completion has been confirmed, and can be stale after a resumed inactivity timer.
* The inactivity timer is restarted when queued bids are processed, not necessarily when they were accepted. A backlog or unavailable Worker can therefore extend the deadline.
* Pagination reads multiple snapshots; concurrent pruning can produce incomplete pages. It does not include accepted bids still in the channel. These reads need a coherent design for the required acceptance and retention semantics.
* The Step loads the entire bounded map on each bid. Replace it with selective chunk loads and check pruning under concurrent readers.
* The installed `dexcli` does not support Rust source visualization, so FDG validation has not been completed.

No authorization boundary is included; this command-line controller is a local demonstration only. RPC timeouts can leave acceptance uncertain; retries need an explicit idempotency contract before production use.
