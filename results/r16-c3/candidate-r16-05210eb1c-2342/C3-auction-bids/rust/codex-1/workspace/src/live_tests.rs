use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, FlowStatus, PullWorkerOptions, Worker,
    WorkerOptions,
};
use uuid::Uuid;

use crate::auction::{BidReply, BidRequest, CloseReply, Ending, LotStatus, deadline_ms, now_ms};
use crate::controller::Controller;
use crate::registry;

fn live_test(test: impl FnOnce(&Client)) {
    let address =
        std::env::var("AUCTION_TEST_DEX").expect("set AUCTION_TEST_DEX to a local Dex server");
    let directory = tempfile::tempdir_in(".").unwrap();
    let cache = Arc::new(
        BlobCache::open(BlobCacheConfig::new(directory.path(), 64 << 20, 10_000).unwrap()).unwrap(),
    );
    let registry = registry().unwrap();
    let client = Client::try_new(
        registry.clone(),
        Arc::clone(&cache),
        ClientOptions::new().server_address(&address),
    )
    .unwrap();
    let worker = Arc::new(
        Worker::try_new(
            registry,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(&address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
        )
        .unwrap(),
    );

    let runner = Arc::clone(&worker);
    let running_worker = thread::spawn(move || runner.start());
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(20), worker.wait_pull_registered())
                    .await
                    .unwrap()
                    .unwrap();
            });
        test(&client);
    }));
    worker.stop();
    running_worker.join().unwrap().unwrap();
    drop(client);
    drop(worker);
    cache.close().unwrap();
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

fn accepted_sequence(controller: &Controller<'_>, lot: &str, id: usize) -> u64 {
    let request = format!("bid-{id}");
    match controller
        .bid(
            lot,
            BidRequest {
                bidder: Some(request.clone()),
                amount_cents: Some(200),
            },
            &request,
        )
        .unwrap()
    {
        BidReply::Accepted { bid } => bid.sequence,
        reply => panic!("expected accepted bid, got {reply:?}"),
    }
}

#[test]
#[ignore = "requires an isolated dexcli dev server"]
fn concurrent_bids_and_retained_pages() {
    live_test(|client| {
        let lot = format!("auction-burst-{}", Uuid::new_v4());
        let controller = Controller::new(client);
        let run_id = controller.start(&lot).unwrap();
        eprintln!("{lot} {run_id}");
        assert!(controller.bids(&lot, None).unwrap().bids.is_empty());

        const BURST: usize = 128;
        let gate = Barrier::new(BURST);
        let mut sequences = thread::scope(|scope| {
            let calls: Vec<_> = (1..=BURST)
                .map(|id| {
                    let (controller, lot, gate) = (&controller, &lot, &gate);
                    scope.spawn(move || {
                        gate.wait();
                        accepted_sequence(controller, lot, id)
                    })
                })
                .collect();
            calls
                .into_iter()
                .map(|call| call.join().unwrap())
                .collect::<Vec<_>>()
        });
        sequences.sort_unstable();
        assert_eq!(sequences, (1..=BURST as u64).collect::<Vec<_>>());

        let first_page = controller.bids(&lot, None).unwrap();
        assert_eq!(first_page.bids.len(), 50);
        assert_eq!(first_page.next_before, Some(79));
        assert_eq!(accepted_sequence(&controller, &lot, 129), 129);
        let next = controller.bids(&lot, first_page.next_before).unwrap();
        assert_eq!(next.bids[0].sequence, 78);
        assert_eq!(accepted_sequence(&controller, &lot, 129), 129);

        for id in 130..=2_105 {
            assert_eq!(accepted_sequence(&controller, &lot, id), id as u64);
        }
        let closing = controller
            .close(&lot, "Sold by seller".into(), "close")
            .unwrap();
        assert!(matches!(closing, CloseReply::Closed { .. }));
        assert_eq!(
            client
                .wait_for_flow_with_timeout(&lot, Duration::from_secs(10))
                .unwrap()
                .status(),
            FlowStatus::Completed
        );
        assert_eq!(controller.status(&lot).unwrap().accepted_count, 2_105);

        let mut cursor = None;
        let mut all = Vec::new();
        loop {
            let page = controller.bids(&lot, cursor).unwrap();
            assert_eq!(page.bids.len(), 50);
            all.extend(page.bids.into_iter().map(|bid| bid.sequence));
            cursor = page.next_before;
            if cursor.is_none() {
                break;
            }
        }
        assert_eq!(all, (106..=2_105).rev().collect::<Vec<_>>());
        assert!(controller.bids(&lot, Some(106)).unwrap().bids.is_empty());
    });
}

#[test]
#[ignore = "requires an isolated dexcli dev server"]
fn inactivity_closes_and_bid_moves_deadline() {
    live_test(|client| {
        let controller = Controller::new(client);
        let idle_lot = format!("auction-idle-{}", Uuid::new_v4());
        let old_deadline = now_ms() + 2_000;
        let idle_run = controller
            .start_at_deadline(&idle_lot, old_deadline)
            .unwrap();
        eprintln!("{idle_lot} {idle_run}");
        let reset_lot = format!("auction-reset-{}", Uuid::new_v4());
        let reset_run = controller
            .start_at_deadline(&reset_lot, old_deadline)
            .unwrap();
        eprintln!("{reset_lot} {reset_run}");
        let BidReply::Accepted { bid } = controller
            .bid(
                &reset_lot,
                BidRequest {
                    bidder: Some("Ada".into()),
                    amount_cents: Some(100),
                },
                "bid",
            )
            .unwrap()
        else {
            panic!("expected an accepted bid");
        };

        let closed = client
            .wait_for_flow_with_timeout(&idle_lot, Duration::from_secs(15))
            .unwrap();
        assert_eq!(closed.status(), FlowStatus::Completed);
        assert_eq!(
            closed.single_output::<Ending>().unwrap(),
            Ending::InactivityUnsold {
                ended_at_ms: old_deadline
            }
        );
        assert!(matches!(
            controller.status(&idle_lot).unwrap().lot,
            LotStatus::Ended {
                ending: Ending::InactivityUnsold { .. }
            }
        ));
        let reopened_deadline = deadline_ms(bid.accepted_at_ms);
        assert!(
            matches!(controller.status(&reset_lot).unwrap().lot, LotStatus::Open {
            inactivity_deadline_ms
        } if inactivity_deadline_ms == reopened_deadline)
        );
        let close = controller
            .close(&reset_lot, "Finished".into(), "close")
            .unwrap();
        assert!(matches!(close, CloseReply::Closed { .. }));
    });
}
