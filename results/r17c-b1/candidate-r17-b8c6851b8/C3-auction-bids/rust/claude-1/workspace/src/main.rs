//! Demo driver: `lot_auction [dex-server-address]` (default 127.0.0.1:8801).
use std::sync::Arc;

use lot_auction::controller::*;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let address = std::env::args().nth(1).unwrap_or_else(|| "127.0.0.1:8801".to_string());
    let cache_dir = std::env::temp_dir().join(format!("lot-auction-cache-{}", std::process::id()));
    let runtime = DexRuntime::start(&address, cache_dir).await?;
    let controller = Arc::new(AuctionController::new(Arc::clone(&runtime.client)));
    let lot = format!("lot-demo-{}", std::process::id());
    let c = Arc::clone(&controller);
    let lot2 = lot.clone();
    tokio::task::spawn_blocking(move || -> Result<(), AuctionError> {
        c.open_lot(&lot2)?;
        println!("invalid bid: {:?}", c.place_bid(&lot2, "", 5.0, None));
        println!("invalid bid: {:?}", c.place_bid(&lot2, "ann", 0.0, None));
        c.place_bid(&lot2, "ann", 10.0, None)?;
        c.place_bid(&lot2, "bob", 12.5, None)?;
        std::thread::sleep(std::time::Duration::from_secs(2));
        println!("state: {:?}", c.lot_state(&lot2)?);
        println!("page: {:?}", c.bids_page(&lot2, None)?);
        c.end_auction(&lot2, "thanks all")?;
        println!("state: {:?}", c.lot_state(&lot2)?);
        println!("late bid: {:?}", c.place_bid(&lot2, "cy", 20.0, None));
        Ok(())
    })
    .await?
    .map_err(|e| format!("{e:?}"))?;
    tokio::task::spawn_blocking(move || {
        drop(controller);
        runtime.stop();
    })
    .await?;
    Ok(())
}
