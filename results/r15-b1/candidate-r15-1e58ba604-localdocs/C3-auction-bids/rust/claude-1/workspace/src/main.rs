//! Controller CLI.
//!   auction [--address HOST:PORT] worker
//!   auction ... open LOT DESCRIPTION [IDLE_SECONDS]
//!   auction ... bid LOT BIDDER AMOUNT_USD
//!   auction ... end LOT [NOTE]
//!   auction ... status LOT
//!   auction ... bids LOT [PAGE]
//!   auction ... demo
use auction::controller::*;
use auction::lot::*;

fn cents(usd: &str) -> i64 {
    (usd.parse::<f64>().unwrap_or(0.0) * 100.0).round() as i64
}

fn main() {
    tracing_subscriber::fmt().init();
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    if args.first().map(String::as_str) == Some("--address") {
        address = args[1].clone();
        args.drain(0..2);
    }
    let cmd = args.first().cloned().unwrap_or_default();
    let a = |i: usize| args.get(i).cloned().unwrap_or_default();
    let dir = std::env::var("AUCTION_CACHE_DIR").unwrap_or_else(|_| format!("{}/auction-cache-{}", std::env::temp_dir().display(), std::process::id()));
    let rt = DexRuntime::start(&address, &dir, cmd == "worker" || cmd == "demo" || cmd == "stress").expect("start Dex runtime");
    let c = rt.client.clone();
    match cmd.as_str() {
        "worker" => {
            println!("worker ready (pid {})", std::process::id());
            loop {
                std::thread::sleep(std::time::Duration::from_secs(3600));
            }
        }
        "open" => {
            let idle = args.get(3).and_then(|s| s.parse().ok());
            open_lot(&c, &a(1), &a(2), idle).expect("open");
            println!("opened {}", a(1));
        }
        "bid" => println!("{:?}", place_bid(&c, &a(1), &a(2), cents(&a(3)))),
        "end" => println!("{:?}", end_auction(&c, &a(1), &a(2))),
        "status" => println!("{:?}", lot_state(&c, &a(1))),
        "bids" => println!("{:#?}", bids_page(&c, &a(1), a(2).parse().unwrap_or(0))),
        "demo" => demo(&c),
        "stress" => {
            // many bidders at once, more bids than are retained
            let (lot, n) = (a(1), a(2).parse::<i64>().unwrap_or(2300));
            open_lot(&c, &lot, "stress lot", None).unwrap();
            let hs: Vec<_> = (0..16).map(|t| { let (c, lot) = (c.clone(), lot.clone());
                std::thread::spawn(move || (0..n / 16).filter(|i| place_bid(&c, &lot, &format!("b{t}"), 100 + i).unwrap().accepted).count()) }).collect();
            let ok: usize = hs.into_iter().map(|h| h.join().unwrap()).sum();
            wait_total(&c, &lot, ok as u64);
            let s = lot_state(&c, &lot).unwrap();
            let last = bids_page(&c, &lot, 40).unwrap();
            println!("accepted {ok}; {s:?}; page40 {} bids has_older={}; page41 {} bids", last.bids.len(), last.has_older, bids_page(&c, &lot, 41).unwrap().bids.len());
        }
        _ => eprintln!("{}", include_str!("main.rs").lines().take(9).collect::<Vec<_>>().join("\n")),
    }
    rt.shutdown();
}

fn wait_total(c: &dex_sdk::Client, lot: &str, n: u64) {
    for _ in 0..200 {
        if lot_state(c, lot).map(|s| s.total_bids).unwrap_or(0) >= n {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

fn demo(c: &std::sync::Arc<dex_sdk::Client>) {
    let lot = format!("lot-{}", std::process::id());
    open_lot(c, &lot, "Antique clock", None).unwrap();
    println!("invalid: {:?}", place_bid(c, &lot, "", 500));
    println!("invalid: {:?}", place_bid(c, &lot, "ann", 0));
    let handles: Vec<_> = (0..120)
        .map(|i| {
            let (c, lot) = (c.clone(), lot.clone());
            std::thread::spawn(move || place_bid(&c, &lot, &format!("b{i}"), 1000 + i).unwrap().accepted)
        })
        .collect();
    let ok = handles.into_iter().filter(|_| true).map(|h| h.join().unwrap()).filter(|x| *x).count();
    println!("concurrent accepted: {ok}");
    wait_total(c, &lot, 120);
    println!("state: {:?}", lot_state(c, &lot).unwrap());
    for p in 0..3 {
        let page = bids_page(c, &lot, p).unwrap();
        println!("page {p}: {} bids, seq {:?}..{:?}, older={}", page.bids.len(),
            page.bids.first().map(|b| b.seq), page.bids.last().map(|b| b.seq), page.has_older);
    }
    println!("end: {:?}", end_auction(c, &lot, "sold offline"));
    for _ in 0..100 {
        if lot_state(c, &lot).unwrap().status != LotStatus::Open { break; }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    println!("state: {:?}", lot_state(c, &lot).unwrap());
    println!("after end: {:?}", place_bid(c, &lot, "late", 9900));
    // idle lot ends unsold
    let idle = format!("{lot}-idle");
    open_lot(c, &idle, "Unwanted vase", Some(3)).unwrap();
    std::thread::sleep(std::time::Duration::from_secs(6));
    println!("idle lot: {:?}", lot_state(c, &idle).unwrap());
}
