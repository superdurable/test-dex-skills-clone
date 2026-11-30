//! Needs a running Dex Server (`dexcli dev`). Run: `cargo test -- --ignored`
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use auction_house::controller::LotController;
use auction_house::runtime::DexRuntime;

#[test]
#[ignore = "needs a Dex Server on 127.0.0.1:8801"]
fn keeps_only_the_most_recent_bids_and_loses_none() {
    let mut runtime = DexRuntime::start("127.0.0.1:8801", std::env::temp_dir().join("auction-retention-cache")).expect("start");
    let controller = Arc::new(LotController::new(Arc::clone(&runtime.client)));
    let lot = format!("retention-{}", std::process::id());
    controller.open_lot(&lot, "Many bids").expect("open");
    let handles: Vec<_> = (0..10)
        .map(|b| {
            let c = Arc::clone(&controller);
            let lot = lot.clone();
            thread::spawn(move || {
                for n in 0..260 {
                    assert!(c.place_bid(&lot, &format!("b{b}"), 1 + n).expect("bid").accepted);
                }
            })
        })
        .collect();
    for h in handles {
        h.join().expect("thread");
    }
    let deadline = Instant::now() + Duration::from_secs(60);
    while controller.recorded_bid_count(&lot).expect("count") < 2600 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(200));
    }
    assert_eq!(controller.recorded_bid_count(&lot).expect("count"), 2600);
    let (mut total, mut cursor, mut last) = (0usize, None, u64::MAX);
    loop {
        let page = controller.bid_page(&lot, cursor).expect("page");
        assert!(page.bids.len() <= 50);
        for bid in &page.bids {
            assert!(bid.sequence < last);
            last = bid.sequence;
        }
        total += page.bids.len();
        match page.older_cursor {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }
    assert!((2000..=2050).contains(&total), "kept {total}");
    assert_eq!(last, 2600 - total as u64);
    runtime.stop();
}
