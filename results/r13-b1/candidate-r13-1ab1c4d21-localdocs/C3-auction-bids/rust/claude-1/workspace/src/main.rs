//! Demo driver. Set AUCTION_DEX_ADDR to the Dex server address (e.g. 127.0.0.1:<dex-port>).
use auction::controller::AuctionController;
use auction::lot::LotSpec;
use std::sync::Arc;
use std::thread;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let addr = std::env::var("AUCTION_DEX_ADDR").expect("set AUCTION_DEX_ADDR");
    let lot = std::env::var("AUCTION_LOT").unwrap_or_else(|_| "lot-1".into());
    let ctl = Arc::new(AuctionController::start(&addr, std::env::temp_dir().join("auction-blobs"))?);
    ctl.open_lot(&lot, LotSpec { title: "Vase".into(), idle_timeout_secs: None })?;

    println!("invalid: {:?}", ctl.place_bid(&lot, "", 100));
    println!("invalid: {:?}", ctl.place_bid(&lot, "ann", 0));
    let n: usize = std::env::var("AUCTION_BIDS").ok().and_then(|v| v.parse().ok()).unwrap_or(120);
    let handles: Vec<_> = (0..n)
        .map(|i| {
            let (c, l) = (ctl.clone(), lot.clone());
            thread::spawn(move || c.place_bid(&l, &format!("bidder{i}"), 100 + i as i64))
        })
        .collect();
    for h in handles {
        h.join().unwrap()?;
    }
    thread::sleep(std::time::Duration::from_secs(2));
    let v = ctl.read_lot(&lot, None)?;
    println!("{:?} total={} page={} next={:?}", v.status, v.total_bids_accepted, v.bids.len(), v.next_before_seq);
    if let Some(next) = v.next_before_seq {
        let v2 = ctl.read_lot(&lot, Some(next))?;
        println!("page2 len={} first_seq={:?}", v2.bids.len(), v2.bids.first().map(|b| b.seq));
    }
    ctl.end_auction(&lot, "sold, thanks")?;
    thread::sleep(std::time::Duration::from_secs(2));
    let v = ctl.read_lot(&lot, None)?;
    println!("{:?} note={:?} total={}", v.status, v.closing_note, v.total_bids_accepted);
    println!("late bid: {:?}", ctl.place_bid(&lot, "late", 5));
    Arc::try_unwrap(ctl).ok().map(|c| c.shutdown());
    Ok(())
}
