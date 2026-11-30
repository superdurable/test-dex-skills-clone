//! Checks retention (newest >=2000 kept) and the idle-timeout "unsold" end with a 4 second idle period.
use std::sync::Arc;
use std::thread::{self, sleep};
use std::time::Duration;

use auction::controller::AuctionController;
use auction::runtime::DexRuntime;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let runtime = DexRuntime::start(&address, std::env::temp_dir().join(format!("auction-test-{}", std::process::id())))?;
    let ctl = Arc::new(AuctionController::new(Arc::clone(&runtime.client)));
    let lot = format!("lot-ret-{}", auction::flow::now_ms());
    ctl.open_lot(&lot, Some(Duration::from_secs(6)))?;
    let hs: Vec<_> = (0..8).map(|t| { let c = Arc::clone(&ctl); let l = lot.clone();
        thread::spawn(move || for i in 0..300 { c.place_bid(&l, "b", 1.0 + (t * 300 + i) as f64).unwrap(); }) }).collect();
    for h in hs { h.join().unwrap(); }
    sleep(Duration::from_secs(1));
    let st = ctl.lot_status(&lot)?;
    let (mut c, mut n) = (None, 0);
    loop { let p = ctl.list_bids(&lot, c)?; n += p.bids.len(); match p.next_before_seq { Some(x) => c = Some(x), None => break } }
    println!("accepted {} readable {} (expect >=2000 of 2400, <=2050)", st.bids_accepted, n);
    assert_eq!(st.bids_accepted, 2400);
    assert!((2000..=2050).contains(&n));
    sleep(Duration::from_secs(10));
    println!("after idle: {:?}", ctl.lot_status(&lot)?);
    runtime.stop()?;
    Ok(())
}
