mod auction;
use auction::*;
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, IdReusePolicy, PullWorkerOptions, Registry,
    StartFlowOptions, Worker, WorkerOptions,
};
use std::{env, error::Error, sync::Arc, time::Duration};

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<String> = env::args().collect();
    if args.len() < 3 {
        return Err(
            "usage: dex-auction <start|bid|close|state|page|worker> <lot-id> [arguments]".into(),
        );
    }
    let address = env::var("DEX_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        env::temp_dir().join(format!("dex-auction-{}", std::process::id())),
        64 * 1024 * 1024,
        10000,
    )?)?);
    let registry = Registry::new().register(AuctionFlow::default())?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        cache.clone(),
        WorkerOptions::new()
            .server_address(&address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
    )?);
    let client = Client::try_new(
        registry,
        cache.clone(),
        ClientOptions::new().server_address(&address),
    )?;
    let w = worker.clone();
    let handle = std::thread::spawn(move || w.start());
    tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;
    let action = args[1].clone();
    let id = args[2].clone();
    let result = tokio::task::spawn_blocking(move || -> Result<(), Box<dyn Error + Send + Sync>> {
        match action.as_str() {
            "start" => {
                let run = client.start_flow_with_options(&AuctionFlow::default(), &id, (), StartFlowOptions::new().id_reuse_policy(IdReusePolicy::Disallow).request_id(format!("auction-start:{id}")))?;
                println!("{}", serde_json::json!({"lot_id":id,"run_id":run}));
            }
            "bid" => {
                let bidder = args.get(3).ok_or("bid requires bidder and integer USD cents")?.clone();
                let amount_cents = args.get(4).ok_or("bid requires integer USD cents")?.parse()?;
                client.invoke_rpc(&id, BID, BidInput { bidder, amount_cents })?;
                println!("accepted");
            }
            "close" => { client.invoke_rpc(&id, CLOSE, args.get(3).ok_or("close requires a note")?.clone())?; println!("close requested"); }
            "state" => { let (state,) = client.get_attributes(&id, (&*STATE,))?; println!("{}", serde_json::to_string_pretty(&state.unwrap_or(State { next_sequence: 1, ending: None }))?); }
            "page" => {
                let (s, current) = client.get_attributes(&id, (&*STATE, &CHUNKS.instance("current")))?;
                let s = s.unwrap_or(State { next_sequence: 1, ending: None });
                let oldest = s.next_sequence.saturating_sub(2000).max(1);
                let cursor: u64 = match args.get(3) { Some(x) => x.parse()?, None => s.next_sequence };
                if cursor > s.next_sequence || cursor < oldest { return Err("page cursor is outside retained history".into()); }
                let mut entries = Vec::new();
                let mut seq = cursor;
                while seq > oldest && entries.len() < 50 {
                    seq -= 1;
                    let first = ((seq - 1) / 50) * 50 + 1;
                    let chunk = if current.as_ref().is_some_and(|c| c.first().is_some_and(|b| b.sequence == first)) { current.clone().unwrap_or_default() } else {
                        let (chunk,) = client.get_attributes(&id, (&CHUNKS.instance(token(first)),))?;
                        chunk.ok_or("page expired during read; retry from newest")?
                    };
                    if let Some(b) = chunk.into_iter().find(|b| b.sequence == seq) { entries.push(b); } else { return Err("page changed during read; retry from newest".into()); }
                }
                println!("{}", serde_json::to_string_pretty(&serde_json::json!({"bids":entries,"next_cursor": if seq > oldest { Some(seq) } else { None }}))?);
            }
            "worker" => { eprintln!("worker ready; press Enter to stop"); let mut line = String::new(); std::io::stdin().read_line(&mut line)?; }
            _ => return Err("unknown command".into()),
        } Ok(())
    }).await?;
    tokio::task::spawn_blocking(move || -> Result<(), Box<dyn Error + Send + Sync>> {
        worker.stop();
        handle.join().map_err(|_| "worker panicked")??;
        drop(worker);
        cache.close()?;
        Ok(())
    })
    .await?
    .map_err(|e| e.to_string())?;
    result.map_err(|e| e.to_string().into())
}
