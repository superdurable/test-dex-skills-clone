//! Needs a Dex Server: set DEX_SERVER_ADDRESS (for example from `dexcli dev`).
use std::sync::Arc;
use std::time::Duration;

use lot_auction::controller::*;

fn address() -> String {
    std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into())
}

fn wait_total(c: &AuctionController, lot: &str, n: u64) {
    for _ in 0..200 {
        if c.lot_state(lot).unwrap().total_bids >= n {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("bids not recorded");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn auction_behaviour() {
    let dir = std::env::temp_dir().join(format!("lot-test-cache-{}", std::process::id()));
    let rt = DexRuntime::start(&address(), dir).await.unwrap();
    let c = Arc::new(AuctionController::new(Arc::clone(&rt.client)));
    let c2 = Arc::clone(&c);
    tokio::task::spawn_blocking(move || {
        let c = c2;
        let tag = std::process::id();

        // Concurrent bids, paging, trimming.
        let lot = format!("t-lot-{tag}");
        c.open_lot(&lot).unwrap();
        assert!(matches!(c.place_bid(&lot, " ", 1.0, None), Err(AuctionError::Refused(_))));
        assert!(matches!(c.place_bid(&lot, "a", -1.0, None), Err(AuctionError::Refused(_))));
        let total = 2300u64;
        let mut handles = vec![];
        for t in 0..23 {
            let c = Arc::clone(&c);
            let lot = lot.clone();
            handles.push(std::thread::spawn(move || {
                for i in 0..100 {
                    c.place_bid(&lot, &format!("b{t}"), 1.0 + i as f64, None).unwrap();
                }
            }));
        }
        for h in handles { h.join().unwrap(); }
        wait_total(&c, &lot, total);
        let st = c.lot_state(&lot).unwrap();
        assert_eq!(st.total_bids, total);
        assert!(st.open);
        let mut cursor = None;
        let mut seen = 0u64;
        let mut expect = total;
        loop {
            let page = c.bids_page(&lot, cursor).unwrap();
            assert!(page.bids.len() <= 50);
            for b in &page.bids { assert_eq!(b.seq, expect); expect -= 1; seen += 1; }
            match page.next_cursor { Some(n) => cursor = Some(n), None => break }
        }
        assert!(seen >= 2000 && seen <= 2050, "retained {seen}");

        // End: later bids refused; state reported.
        c.end_auction(&lot, "sold out").unwrap();
        let st = c.lot_state(&lot).unwrap();
        assert!(!st.open);
        assert_eq!(st.end_reason.as_deref(), Some("closed-by-seller"));
        assert_eq!(st.closing_note.as_deref(), Some("sold out"));
        assert!(matches!(c.place_bid(&lot, "z", 5.0, None), Err(AuctionError::Refused(_))));
        assert!(matches!(c.end_auction(&lot, "again"), Err(AuctionError::Refused(_))));

        // Idle timeout and restart by bids.
        let idle = format!("t-idle-{tag}");
        c.open_lot_with_idle_timeout(&idle, Duration::from_secs(6)).unwrap();
        std::thread::sleep(Duration::from_secs(4));
        c.place_bid(&idle, "a", 3.0, None).unwrap();
        std::thread::sleep(Duration::from_secs(4)); // 8s since start, 4s since bid
        assert!(c.lot_state(&idle).unwrap().open);
        std::thread::sleep(Duration::from_secs(5));
        let st = c.lot_state(&idle).unwrap();
        assert!(!st.open);
        assert_eq!(st.end_reason.as_deref(), Some("unsold-no-bids-for-30-days"));
        assert_eq!(st.total_bids, 1);
    })
    .await
    .unwrap();
    tokio::task::spawn_blocking(move || {
        drop(c);
        rt.stop();
    })
    .await
    .unwrap();
}
