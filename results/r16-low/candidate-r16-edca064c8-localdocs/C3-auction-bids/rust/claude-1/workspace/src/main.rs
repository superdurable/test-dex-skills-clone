//! Demo controller: starts the Worker, then triggers every user action and reads state.
//! Usage: DEX_SERVER_ADDRESS=127.0.0.1:8801 cargo run [lot-id]
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use auction::controller::AuctionController;
use auction::runtime::DexRuntime;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let lot = std::env::args().nth(1).unwrap_or_else(|| format!("lot-demo-{}", auction::flow::now_ms()));
    let cache = std::env::temp_dir().join(format!("auction-cache-{}", std::process::id()));
    let runtime = DexRuntime::start(&address, cache)?;
    let ctl = Arc::new(AuctionController::new(Arc::clone(&runtime.client)));

    ctl.open_lot(&lot, None)?;
    println!("status: {:?}", ctl.lot_status(&lot)?);

    println!("invalid (no bidder): {:?}", ctl.place_bid(&lot, "", 5.0).map_err(|e| e.to_string()));
    println!("invalid (amount 0): {:?}", ctl.place_bid(&lot, "ann", 0.0).map_err(|e| e.to_string()));
    println!("invalid (negative): {:?}", ctl.place_bid(&lot, "ann", -3.0).map_err(|e| e.to_string()));

    // 20 bidders x 15 bids at the same moment: none may be refused or lost.
    let handles: Vec<_> = (0..20)
        .map(|b| {
            let ctl = Arc::clone(&ctl);
            let lot = lot.clone();
            thread::spawn(move || {
                for i in 0..15 {
                    ctl.place_bid(&lot, &format!("bidder-{b}"), 10.0 + (b * 15 + i) as f64).unwrap();
                }
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
    thread::sleep(Duration::from_secs(1));
    let status = ctl.lot_status(&lot)?;
    println!("status after concurrent bids: {status:?}");
    let mut cursor = None;
    let mut seen = 0;
    loop {
        let page = ctl.list_bids(&lot, cursor)?;
        if seen == 0 {
            println!("newest page: first={:?} last={:?}", page.bids.first(), page.bids.last());
        }
        seen += page.bids.len();
        match page.next_before_seq {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }
    println!("paged through {seen} bids");

    println!("end: {:?}", ctl.end_auction(&lot, "sold to the highest bidder")?);
    println!("status: {:?}", ctl.lot_status(&lot)?);
    println!("late bid: {:?}", ctl.place_bid(&lot, "zed", 999.0).map_err(|e| e.to_string()));
    runtime.stop()?;
    Ok(())
}
