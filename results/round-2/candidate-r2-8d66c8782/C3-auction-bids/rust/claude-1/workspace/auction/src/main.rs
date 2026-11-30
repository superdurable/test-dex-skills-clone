//! Demo: start the process, then drive every user action through the controller.
//! Needs a Dex Server, e.g. `dexcli dev` (default 127.0.0.1:8801).

use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use auction_house::controller::LotController;
use auction_house::runtime::DexRuntime;

fn wait_until_ended(controller: &LotController, lot: &str) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while controller.is_running(lot).unwrap_or(true) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(200));
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let address = std::env::var("DEX_SERVER").unwrap_or_else(|_| "127.0.0.1:8801".to_string());
    let cache_dir = std::env::temp_dir().join("auction-house-cache");
    let mut runtime = DexRuntime::start(&address, cache_dir)?;
    let controller = Arc::new(LotController::new(Arc::clone(&runtime.client)));
    let run_tag = std::process::id();

    // Lot 1: concurrent bidders, invalid bids, paging, then the seller ends it.
    let lot = format!("vase-{run_tag}");
    controller.open_lot(&lot, "Ming vase")?;
    println!("bad bids: {:?} / {:?}", controller.place_bid(&lot, "", 500)?, controller.place_bid(&lot, "ann", 0)?);
    let handles: Vec<_> = (0..8)
        .map(|bidder| {
            let controller = Arc::clone(&controller);
            let lot = lot.clone();
            thread::spawn(move || {
                for n in 0..30 {
                    let receipt = controller.place_bid(&lot, &format!("bidder-{bidder}"), 100 + n).expect("bid refused");
                    assert!(receipt.accepted);
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().expect("bidder thread");
    }
    controller.end_auction(&lot, "Sold privately, thank you all")?;
    wait_until_ended(&controller, &lot);
    println!("lot view: {:?}, recorded bids: {}", controller.lot_view(&lot)?, controller.recorded_bid_count(&lot)?);
    let mut cursor = None;
    loop {
        let page = controller.bid_page(&lot, cursor)?;
        println!(
            "page of {} (newest seq {:?}), older cursor {:?}",
            page.bids.len(),
            page.bids.first().map(|b| b.sequence),
            page.older_cursor
        );
        match page.older_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    println!("bid after end: {:?}", controller.place_bid(&lot, "late", 999).map(|r| r.accepted));

    // Lot 2: nobody bids for 30 days (the Timer is skipped, not shortened).
    let quiet = format!("quiet-{run_tag}");
    controller.open_lot(&quiet, "Old clock")?;
    controller.skip_unsold_timer(&quiet)?;
    wait_until_ended(&controller, &quiet);
    println!("quiet lot: {:?}", controller.lot_view(&quiet)?);

    runtime.stop();
    Ok(())
}
