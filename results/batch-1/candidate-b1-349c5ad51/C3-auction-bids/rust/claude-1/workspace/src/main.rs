//! Demo controller: starts the Worker, opens lots, and exercises every user action
//! against a local Dex Server (`dexcli dev`). Usage: `auction_house [server-address]`.

use std::sync::Arc;
use std::thread;

use auction_house::controller::{AuctionController, ControllerError};
use auction_house::lot::BidReceipt;
use auction_house::runtime::DexRuntime;

fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> impl std::future::Future<Output = T> {
    async move { tokio::task::spawn_blocking(f).await.expect("blocking task panicked") }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let address = std::env::args().nth(1).unwrap_or_else(|| "127.0.0.1:8801".to_string());
    let runtime = DexRuntime::start(&address, std::env::temp_dir().join("auction-house-cache")).await?;
    let outcome = demo(&runtime).await;
    // Dropping the Client blocks, so shut down off the async executor thread.
    blocking(move || runtime.shutdown()).await?;
    outcome
}

async fn demo(runtime: &DexRuntime) -> Result<(), Box<dyn std::error::Error>> {
    let controller = Arc::new(AuctionController::new(Arc::clone(&runtime.client)));
    let run = std::process::id();
    let lot = format!("lot-demo-{run}");

    let c = Arc::clone(&controller);
    let lot_id = lot.clone();
    blocking(move || -> Result<(), ControllerError> {
        c.start_lot(&lot_id)?;
        println!("invalid, no bidder:  {:?}", c.place_bid(&lot_id, "  ", 500)?);
        println!("invalid, amount 0:   {:?}", c.place_bid(&lot_id, "ann", 0)?);
        println!("invalid, negative:   {:?}", c.place_bid(&lot_id, "ann", -5)?);
        // Many bidders at once; none may be refused.
        let handles: Vec<_> = (0..20)
            .map(|bidder| {
                let (c, lot_id) = (Arc::clone(&c), lot_id.clone());
                thread::spawn(move || {
                    (0..15)
                        .map(|n| c.place_bid(&lot_id, &format!("bidder-{bidder}"), 100 + n))
                        .filter(|r| !matches!(r, Ok(BidReceipt::Accepted)))
                        .count()
                })
            })
            .collect();
        let refused: usize = handles.into_iter().map(|h| h.join().unwrap()).sum();
        println!("concurrent bids refused: {refused} (of 300)");
        println!("end:                 {:?}", c.end_auction(&lot_id, "Sold to the room")?);
        Ok(())
    })
    .await
    .map_err(|e| format!("{e:?}"))?;

    // Wait until the lot has ended and every accepted bid is recorded.
    let c = Arc::clone(&controller);
    let lot_id = lot.clone();
    blocking(move || -> Result<(), ControllerError> {
        for _ in 0..100 {
            let view = c.lot_view(&lot_id)?;
            if view.bids_recorded == 300 && matches!(view.status, auction_house::controller::LotStatus::Ended(_)) {
                break;
            }
            thread::sleep(std::time::Duration::from_millis(200));
        }
        println!("view:                {:?}", c.lot_view(&lot_id)?);
        let mut page = c.bid_page(&lot_id, None)?;
        let mut pages = 1;
        println!("newest page: {} bids, first sequence {}", page.bids.len(), page.bids[0].sequence);
        while let Some(token) = page.older_page.clone() {
            page = c.bid_page(&lot_id, Some(&token))?;
            pages += 1;
        }
        println!("pages read back to the oldest: {pages}");
        println!("bid after end:       {:?}", c.place_bid(&lot_id, "late", 1000)?);

        // A lot nobody bids on ends unsold; here the 30 day Timer is fired through the Client (no bids, so the first wait).
        let quiet = format!("lot-quiet-{}", std::process::id());
        c.start_lot(&quiet)?;
        thread::sleep(std::time::Duration::from_secs(1));
        c.skip_inactivity_timer(&quiet, 1)?;
        for _ in 0..100 {
            if c.lot_view(&quiet)?.status != auction_house::controller::LotStatus::Open {
                break;
            }
            thread::sleep(std::time::Duration::from_millis(200));
        }
        println!("quiet lot:           {:?}", c.lot_view(&quiet)?);
        Ok(())
    })
    .await
    .map_err(|e| format!("{e:?}"))?;

    Ok(())
}
