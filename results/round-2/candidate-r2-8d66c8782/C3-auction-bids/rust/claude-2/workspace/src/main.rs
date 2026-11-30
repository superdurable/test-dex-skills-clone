//! Demo driver: starts the Worker and Client, then exercises every user action.
//! Needs a Dex Server, for example `dexcli dev` (default address below).

use std::path::PathBuf;

use lot_auction::controller::{describe_ending, LotController};
use lot_auction::lot_flow::LotStatus;
use lot_auction::runtime::DexRuntime;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let runtime = DexRuntime::start(&address, PathBuf::from(".dex-cache")).await?;
    let controller = LotController::new(runtime.client.clone());

    let demo = tokio::task::spawn_blocking(move || -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let lot = "lot-demo-1";
        controller.open_lot(lot).map_err(|e| format!("{e:?}"))?;
        println!("empty bidder -> {:?}", controller.place_bid(lot, " ", 500));
        println!("zero amount  -> {:?}", controller.place_bid(lot, "ann", 0));
        for i in 1..=120 {
            controller.place_bid(lot, &format!("bidder-{}", i % 7), i * 100).map_err(|e| format!("{e:?}"))?;
        }
        std::thread::sleep(std::time::Duration::from_secs(2));
        let page = controller.bids_page(lot, None).map_err(|e| format!("{e:?}"))?;
        println!("newest page: {} bids, first seq {:?}, older token {:?}",
            page.bids.len(), page.bids.first().map(|b| b.sequence), page.older_page_token);
        println!("end -> {:?}", controller.end_auction(lot, "sold to the room"));
        std::thread::sleep(std::time::Duration::from_secs(2));
        let view = controller.lot_view(lot).map_err(|e| format!("{e:?}"))?;
        if let LotStatus::Ended(ending) = &view.status {
            println!("ended: {} ({} bids)", describe_ending(ending), view.accepted_bids);
        }
        println!("late bid -> {:?}", controller.place_bid(lot, "late", 100));
        Ok(())
    })
    .await?;
    tokio::task::spawn_blocking(move || runtime.shutdown()).await?;
    demo.map_err(|e| e.to_string().into())
}
