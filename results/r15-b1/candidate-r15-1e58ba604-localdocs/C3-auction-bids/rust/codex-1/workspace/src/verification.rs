use std::sync::{Arc, Barrier};
use std::thread;
use std::time::{Duration, Instant};

use dex_sdk::{BlobCache, BlobCacheConfig, Client, ClientOptions, FlowStatus};
use uuid::Uuid;

use crate::controller::Controller;
use crate::flow::{Bid, BidInput, BidResult, EndResult, Ending, now_ms};
use crate::registry;

fn bid(controller: &Controller<'_>, lot: &str, id: &str) -> Bid {
    let result = controller
        .bid(
            lot,
            id,
            BidInput {
                bidder: Some(id.into()),
                amount_usd: "10.25".into(),
            },
        )
        .unwrap();
    match result {
        BidResult::Accepted { bid } => bid,
        other => panic!("expected accepted bid, received {other:?}"),
    }
}

#[test]
#[ignore = "requires a running auction Worker and isolated Dex Server"]
fn auction_lifecycle() {
    let server = std::env::var("AUCTION_TEST_SERVER").expect("set AUCTION_TEST_SERVER");
    let prefix = format!("auction-check-{}", Uuid::new_v4());
    let cache_dir = std::path::Path::new(".local").join(&prefix);
    let cache = Arc::new(
        BlobCache::open(BlobCacheConfig::new(cache_dir.clone(), 16 * 1024 * 1024, 500).unwrap())
            .unwrap(),
    );
    let client = Client::try_new(
        registry().unwrap(),
        Arc::clone(&cache),
        ClientOptions::new().server_address(server),
    )
    .unwrap();
    let controller = Controller::new(&client);

    let run = controller.start(&prefix, "start").unwrap();
    println!("{prefix} {run}");
    let initial = controller.status(&prefix).unwrap();
    assert_eq!(
        initial.idle_deadline_ms - initial.started_at_ms,
        30 * 86_400_000
    );
    assert!(controller.bids(&prefix, None).unwrap().bids.is_empty());

    const CONCURRENT: usize = 48;
    let barrier = Barrier::new(CONCURRENT);
    let mut sequences = thread::scope(|scope| {
        let tasks: Vec<_> = (0..CONCURRENT)
            .map(|i| {
                let (controller, prefix, barrier) = (&controller, &prefix, &barrier);
                scope.spawn(move || {
                    barrier.wait();
                    bid(controller, prefix, &format!("parallel-{i}")).sequence
                })
            })
            .collect();
        tasks
            .into_iter()
            .map(|task| task.join().unwrap())
            .collect::<Vec<_>>()
    });
    sequences.sort_unstable();
    assert_eq!(sequences, (1..=CONCURRENT as u64).collect::<Vec<_>>());

    for sequence in (CONCURRENT as u64 + 1)..=2_050 {
        assert_eq!(
            bid(&controller, &prefix, &format!("bid-{sequence}")).sequence,
            sequence
        );
    }
    let first_page = controller.bids(&prefix, None).unwrap();
    assert_eq!(first_page.bids.len(), 50);
    assert_eq!(first_page.next_before, Some(2_001));
    let last_bid = bid(&controller, &prefix, "bid-2051");
    assert_eq!(last_bid.sequence, 2_051);
    assert_eq!(bid(&controller, &prefix, "bid-2051"), last_bid);
    assert_eq!(
        controller
            .bids(&prefix, first_page.next_before)
            .unwrap()
            .bids[0]
            .sequence,
        2_000
    );

    let sold_note = "Seller closed the lot.";
    assert!(
        matches!(controller.end(&prefix, "end", sold_note.into()).unwrap(),
        EndResult::Ended { ending: Ending::Seller { note, .. } } if note == sold_note)
    );
    let closed = client
        .wait_for_flow_with_timeout(&prefix, Duration::from_secs(10))
        .unwrap();
    assert_eq!(closed.status(), FlowStatus::Completed);
    assert_eq!(
        closed.single_output::<Ending>().unwrap(),
        controller.status(&prefix).unwrap().ending.unwrap()
    );
    let mut cursor = None;
    let mut observed = Vec::new();
    loop {
        let page = controller.bids(&prefix, cursor).unwrap();
        assert_eq!(page.bids.len(), 50);
        observed.extend(page.bids.into_iter().map(|bid| bid.sequence));
        let Some(next) = page.next_before else { break };
        cursor = Some(next);
    }
    assert_eq!(observed, (52..=2_051).rev().collect::<Vec<_>>());
    assert!(controller.bids(&prefix, Some(52)).unwrap().cursor_expired);
    assert_eq!(bid(&controller, &prefix, "bid-2051"), last_bid);
    assert!(
        matches!(controller.end(&prefix, "end-again", "different".into()).unwrap(),
        EndResult::AlreadyEnded { ending: Ending::Seller { note, .. } } if note == sold_note)
    );

    let idle = format!("{prefix}-idle");
    let run = controller
        .start_with_idle_window(&idle, "start", Duration::from_secs(4))
        .unwrap();
    println!("{idle} {run}");
    let original_deadline = controller.status(&idle).unwrap().idle_deadline_ms;
    let until_bid = Instant::now() + Duration::from_secs(3);
    while now_ms() + 2_000 < original_deadline {
        assert!(Instant::now() < until_bid);
        thread::sleep(Duration::from_millis(10));
    }
    let idle_bid = bid(&controller, &idle, "reset-clock");
    let deadline = controller.status(&idle).unwrap().idle_deadline_ms;
    assert_eq!(deadline, idle_bid.accepted_at_ms + 4_000);
    while now_ms() < original_deadline + 1_100 {
        thread::sleep(Duration::from_millis(10));
    }
    assert!(controller.status(&idle).unwrap().ending.is_none());
    let expected = Ending::InactivityUnsold {
        ended_at_ms: deadline,
    };
    let ended = client
        .wait_for_flow_with_timeout(&idle, Duration::from_secs(10))
        .unwrap();
    assert_eq!(ended.status(), FlowStatus::Completed);
    assert_eq!(ended.single_output::<Ending>().unwrap(), expected);
    assert_eq!(controller.status(&idle).unwrap().ending, Some(expected));
    assert_eq!(controller.bids(&idle, None).unwrap().bids, vec![idle_bid]);

    drop(client);
    cache.close().unwrap();
    drop(cache);
    std::fs::remove_dir_all(cache_dir).unwrap();
}
