# Auction lot (Dex, Rust)
One Flow (`AuctionLotFlow`) per lot; Flow ID = lot ID. Code: `src/lot.rs` (process), `src/controller.rs` + `src/main.rs` (controller).

    dexcli dev --dex-port P --web-port W --zd-data-dir DIR --connectors-mcp=false --open=false
    cargo run -- --address 127.0.0.1:P worker            # the process
    cargo run -- --address 127.0.0.1:P open LOT "desc" [IDLE_SECONDS]
    cargo run -- ... bid LOT BIDDER USD | end LOT NOTE | status LOT | bids LOT [PAGE]
    cargo run -- ... demo   # runs its own worker; also `stress LOT N`
