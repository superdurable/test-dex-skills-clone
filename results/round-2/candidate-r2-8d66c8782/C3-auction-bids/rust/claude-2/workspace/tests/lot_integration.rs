//! Runs against a real Dex Server: `dexcli dev` (default 127.0.0.1:8801).

use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use lot_auction::controller::{LotController, LotView};
use lot_auction::lot_flow::{BidOutcome, BidRejection, EndOutcome, LotEnding, LotStatus};
use lot_auction::runtime::DexRuntime;

fn unique(prefix: &str) -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    format!("{prefix}-{nanos}")
}

fn wait_until(what: &str, mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while Instant::now() < deadline {
        if check() {
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
    panic!("timed out waiting for {what}");
}

fn view(c: &LotController, lot: &str) -> LotView {
    c.lot_view(lot).expect("view")
}

fn all_sequences(c: &LotController, lot: &str) -> Vec<u64> {
    let mut seen = Vec::new();
    let mut token = None;
    loop {
        let page = c.bids_page(lot, token).unwrap();
        assert!(page.bids.len() <= 50);
        seen.extend(page.bids.iter().map(|b| b.sequence));
        match page.older_page_token {
            Some(next) => token = Some(next),
            None => break,
        }
    }
    seen
}

fn bid_from_many(c: &Arc<LotController>, lot: &str, bidders: usize, each: i64) {
    let handles: Vec<_> = (0..bidders)
        .map(|b| {
            let (c, lot) = (c.clone(), lot.to_string());
            thread::spawn(move || {
                for i in 1..=each {
                    let outcome = c.place_bid(&lot, &format!("bidder-{b}"), i).unwrap();
                    assert_eq!(outcome, BidOutcome::Accepted);
                }
            })
        })
        .collect();
    handles.into_iter().for_each(|h| h.join().unwrap());
}

async fn with_controller<F: FnOnce(Arc<LotController>) + Send + 'static>(test: F) {
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let dir = tempfile::tempdir().unwrap();
    let runtime = DexRuntime::start(&address, dir.path().to_path_buf()).await.unwrap();
    let controller = Arc::new(LotController::new(runtime.client.clone()));
    tokio::task::spawn_blocking(move || test(controller)).await.unwrap();
    tokio::task::spawn_blocking(move || runtime.shutdown()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn invalid_bids_are_refused_with_a_reason() {
    with_controller(|c| {
        let lot = unique("invalid");
        c.open_lot(&lot).unwrap();
        assert_eq!(c.place_bid(&lot, "  ", 100).unwrap(), BidOutcome::Rejected(BidRejection::MissingBidder));
        assert_eq!(c.place_bid(&lot, "ann", 0).unwrap(), BidOutcome::Rejected(BidRejection::AmountNotPositive));
        assert_eq!(c.place_bid(&lot, "ann", -5).unwrap(), BidOutcome::Rejected(BidRejection::AmountNotPositive));
        assert_eq!(view(&c, &lot).accepted_bids, 0);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_bids_are_all_kept_and_paged_newest_first_then_seller_ends() {
    with_controller(|c| {
        let lot = unique("concurrent");
        c.open_lot(&lot).unwrap();
        bid_from_many(&c, &lot, 8, 30);
        wait_until("240 bids recorded", || view(&c, &lot).accepted_bids == 240);
        assert_eq!(all_sequences(&c, &lot), (1..=240).rev().collect::<Vec<u64>>());
        assert_eq!(c.bids_page(&lot, None).unwrap().bids.len(), 50);

        assert_eq!(c.end_auction(&lot, "thanks all").unwrap(), EndOutcome::Accepted);
        wait_until("lot ended", || matches!(view(&c, &lot).status, LotStatus::Ended(_)));
        let v = view(&c, &lot);
        assert_eq!(v.status, LotStatus::Ended(LotEnding::ClosedBySeller { note: "thanks all".into() }));
        assert_eq!(v.accepted_bids, 240);
        assert_eq!(c.place_bid(&lot, "late", 1).unwrap(), BidOutcome::Rejected(BidRejection::AuctionEnded));
        assert_eq!(c.end_auction(&lot, "again").unwrap(), EndOutcome::AlreadyEnded);
        assert_eq!(c.bids_page(&lot, None).unwrap().bids.len(), 50);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn only_recent_bids_are_retained() {
    with_controller(|c| {
        let lot = unique("retention");
        c.open_lot(&lot).unwrap();
        bid_from_many(&c, &lot, 8, 300);
        wait_until("2400 bids recorded", || view(&c, &lot).accepted_bids == 2400);
        let seen = all_sequences(&c, &lot);
        assert!(seen.len() >= 2000 && seen.len() <= 2050, "kept {}", seen.len());
        assert_eq!(seen[0], 2400);
        assert!(seen.windows(2).all(|w| w[0] == w[1] + 1));
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn lot_ends_unsold_after_30_quiet_days() {
    with_controller(|c| {
        let lot = unique("unsold");
        c.open_lot(&lot).unwrap();
        assert_eq!(view(&c, &lot).status, LotStatus::Open);
        assert_eq!(c.place_bid(&lot, "ann", 100).unwrap(), BidOutcome::Accepted);
        wait_until("bid recorded", || view(&c, &lot).accepted_bids == 1);
        // Fire the Timer of the wait registered after the bid; the business duration stays 30 days.
        let mut last = None;
        wait_until("timer skipped", || match c.skip_inactivity_timer(&lot, 2) {
            Ok(()) => true,
            Err(e) => {
                last = Some(format!("{e:?}"));
                
                false
            }
        });
        wait_until("lot unsold", || view(&c, &lot).status == LotStatus::Ended(LotEnding::Unsold));
        assert_eq!(view(&c, &lot).accepted_bids, 1);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn lot_without_bids_also_ends_unsold() {
    with_controller(|c| {
        let lot = unique("unsold-empty");
        c.open_lot(&lot).unwrap();
        wait_until("timer skipped", || c.skip_inactivity_timer(&lot, 1).is_ok());
        wait_until("lot unsold", || view(&c, &lot).status == LotStatus::Ended(LotEnding::Unsold));
        assert_eq!(view(&c, &lot).accepted_bids, 0);
    })
    .await;
}
