//! Needs a local Dex Server: run `dexcli dev`, then `cargo test -- --nocapture`.

use std::sync::Arc;

use auction_house::controller::{AuctionController, ControllerError};
use auction_house::runtime::DexRuntime;

#[tokio::test(flavor = "multi_thread")]
async fn keeps_only_the_newest_2000_bids_newest_first() {
    let runtime = DexRuntime::start("127.0.0.1:8801", std::env::temp_dir().join("auction-test-cache"))
        .await
        .unwrap();
    let controller = Arc::new(AuctionController::new(Arc::clone(&runtime.client)));
    let c = Arc::clone(&controller);
    tokio::task::spawn_blocking(move || {
        let lot = format!("lot-retention-{}", std::process::id());
        c.start_lot(&lot).unwrap();
        let handles: Vec<_> = (0..10)
            .map(|b| {
                let (c, lot) = (Arc::clone(&c), lot.clone());
                std::thread::spawn(move || {
                    for n in 0..265 {
                        c.place_bid(&lot, &format!("b{b}"), 1 + n).unwrap();
                    }
                })
            })
            .collect();
        handles.into_iter().for_each(|h| h.join().unwrap());
        c.end_auction(&lot, "done").unwrap();
        for _ in 0..300 {
            if c.lot_view(&lot).unwrap().bids_recorded == 2650
                && c.lot_view(&lot).unwrap().status != auction_house::controller::LotStatus::Open
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        assert_eq!(c.lot_view(&lot).unwrap().bids_recorded, 2650);
        let mut page = c.bid_page(&lot, None).unwrap();
        assert_eq!(page.bids[0].sequence, 2649);
        let (mut total, mut newest_first, mut last) = (page.bids.len(), true, page.bids[0].sequence + 1);
        loop {
            for bid in &page.bids {
                newest_first &= bid.sequence + 1 == last;
                last = bid.sequence;
            }
            let Some(token) = page.older_page.clone() else { break };
            page = c.bid_page(&lot, Some(&token)).unwrap();
            total += page.bids.len();
        }
        println!("retained {total} bids, oldest sequence {last}");
        assert!(newest_first && total >= 2000 && total <= 2050);
        assert!(matches!(c.bid_page(&lot, Some("000000000000")), Err(ControllerError::PageNotFound)));
        assert!(matches!(c.bid_page(&lot, Some("junk")), Err(ControllerError::InvalidPageToken)));
    })
    .await
    .unwrap();
    drop(controller);
    tokio::task::spawn_blocking(move || runtime.shutdown()).await.unwrap().unwrap();
}
