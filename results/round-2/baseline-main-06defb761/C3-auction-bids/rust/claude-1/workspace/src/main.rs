//! Minimal controller: starts the process, triggers every user action, reads state.
//! Needs a local Dex Server: `dexcli dev`.
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use auction_lot::controller::AuctionController;
use auction_lot::runtime::DexRuntime;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache_dir = std::env::temp_dir().join(format!("auction-cache-{}", std::process::id()));
    let runtime = DexRuntime::start(&address, cache_dir.clone()).await?;
    let controller = Arc::new(AuctionController::new(Arc::clone(&runtime.client)));
    let lot = format!("demo-{}", std::process::id());

    let c = controller;
    let l = lot.clone();
    // Client calls block; run the scenario off the async executor.
    tokio::task::spawn_blocking(move || -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        c.open_lot(&l, "Antique clock")?;
        println!("status: {:?}", c.get_lot_status(&l)?);
        println!("invalid: {:?}", c.place_bid(&l, "", 100)?);
        println!("invalid: {:?}", c.place_bid(&l, "zed", 0)?);
        let handles: Vec<_> = (0..8)
            .map(|b| {
                let (c, l) = (Arc::clone(&c), l.clone());
                thread::spawn(move || {
                    (0..30).map(|i| c.place_bid(&l, &format!("bidder-{b}"), 100 + i).unwrap()).count()
                })
            })
            .collect();
        for h in handles { h.join().unwrap(); }
        println!("end: {:?}", c.end_auction(&l, "sold to the room")?);
        println!("closed: {}", c.wait_until_closed(&l, Duration::from_secs(60))?);
        let mut page = Some(0);
        while let Some(p) = page {
            let got = c.get_bids_page(&l, p)?;
            println!("page {p}: {} bids, newest seq {:?}, total {}", got.bids.len(), got.bids.first().map(|b| b.sequence), got.total_accepted);
            page = got.next_page;
        }
        println!("late bid: {:?}", c.place_bid(&l, "late", 999)?);
        println!("status: {:?}", c.get_lot_status(&l)?);
        drop(c);
        Ok(())
    })
    .await?
    .map_err(|e| e as Box<dyn std::error::Error>)?;
    tokio::task::spawn_blocking(move || runtime.shutdown()).await?;
    Ok(())
}
