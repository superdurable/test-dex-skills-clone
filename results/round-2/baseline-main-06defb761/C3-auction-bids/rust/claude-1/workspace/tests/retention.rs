//! Needs `dexcli dev`; run: DEX_SERVER_ADDRESS=127.0.0.1:8803 cargo test -- --ignored
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use auction_lot::controller::{AuctionController, LotView};
use auction_lot::runtime::DexRuntime;

#[test]
#[ignore = "requires dexcli dev"]
fn keeps_only_newest_2000_and_pages_newest_first() {
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let dir = tempfile::tempdir().unwrap();
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let runtime = rt.block_on(DexRuntime::start(&address, dir.path().to_path_buf())).unwrap();
    let c = Arc::new(AuctionController::new(Arc::clone(&runtime.client)));
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let lot = format!("ret-{nanos}");
    c.open_lot(&lot, "x").unwrap();
    let threads: Vec<_> = (0..4)
        .map(|t| {
            let (c, lot) = (Arc::clone(&c), lot.clone());
            std::thread::spawn(move || {
                for i in 0..575 {
                    assert_eq!(c.place_bid(&lot, &format!("b{t}"), 1 + i).unwrap(), auction_lot::flow::BidOutcome::Accepted);
                }
            })
        })
        .collect();
    for t in threads { t.join().unwrap(); }
    let deadline = std::time::Instant::now() + Duration::from_secs(60);
    loop {
        let p = c.get_bids_page(&lot, 0).unwrap();
        if p.total_accepted == 2300 { break; }
        assert!(std::time::Instant::now() < deadline, "recorded {}", p.total_accepted);
        std::thread::sleep(Duration::from_millis(200));
    }
    let (mut page, mut seen, mut last) = (Some(0), 0, u64::MAX);
    while let Some(p) = page {
        let got = c.get_bids_page(&lot, p).unwrap();
        for b in &got.bids { assert!(b.sequence < last); last = b.sequence; seen += 1; }
        page = got.next_page;
    }
    assert_eq!(seen, 2000);
    assert_eq!(last, 301);
    assert_eq!(c.get_lot_status(&lot).unwrap(), LotView::Open);
    drop(rt);
    runtime.shutdown();
}
