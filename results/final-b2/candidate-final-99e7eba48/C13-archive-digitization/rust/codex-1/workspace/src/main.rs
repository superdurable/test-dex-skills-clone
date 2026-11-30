mod flow;
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, IdReusePolicy, PullWorkerOptions, Registry,
    StartFlowOptions, Worker, WorkerOptions,
};
use flow::{COLOR, Collection, DigitizationFlow, OCR, STOP, STOP_DIGITIZATION};
use std::{env, error::Error, path::PathBuf, sync::Arc, thread, time::Duration};

fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<String> = env::args().collect();
    let usage = "usage: city-archive worker | start FLOW_ID REQUEST_ID CUSTOMER BOXES | stop FLOW_ID | state FLOW_ID";
    let command = args.get(1).ok_or(usage)?;
    let address = env::var("DEX_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache_dir = PathBuf::from(
        env::var("DEX_CACHE")
            .unwrap_or_else(|_| format!(".cache/city-archive-{}", std::process::id())),
    );
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir,
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let registry = Registry::new().register(DigitizationFlow::default())?;
    if command == "worker" {
        let worker = Arc::new(Worker::try_new(
            registry,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(&address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
        )?);
        let running = Arc::clone(&worker);
        let handle = thread::spawn(move || running.start());
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()?;
        if let Err(e) = rt.block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
        }) {
            worker.stop();
            let _ = handle.join();
            return Err(e.into());
        } else {
            rt.block_on(async { worker.wait_pull_registered().await })?;
        }
        eprintln!("Worker registered; press Enter to shut down");
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        worker.stop();
        handle.join().map_err(|_| "worker panicked")??;
    } else {
        let client = Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(&address),
        )?;
        match command.as_str() {
            "start" if args.len() == 6 => {
                let boxes: u32 = args[5].parse()?;
                if !(1..=2000).contains(&boxes)
                    || args[4].trim().is_empty()
                    || args[2].is_empty()
                    || args[3].is_empty()
                {
                    return Err(
                        "customer, flow and request IDs must be nonempty; boxes must be 1..=2000"
                            .into(),
                    );
                }
                let input = Collection {
                    customer: args[4].clone(),
                    boxes,
                };
                let options = StartFlowOptions::new()
                    .request_id(&args[3])
                    .ignore_already_started(true)
                    .id_reuse_policy(IdReusePolicy::Disallow);
                let run = client.start_flow_with_options(
                    &DigitizationFlow::default(),
                    &args[2],
                    input,
                    options,
                )?;
                println!("{}", serde_json::json!({"flow_id": args[2], "run_id": run}));
            }
            "stop" if args.len() == 3 => {
                client.invoke_rpc_without_input(&args[2], STOP_DIGITIZATION)?;
                println!("stop accepted");
            }
            "state" if args.len() == 3 => {
                let (ocr, color, stopped) =
                    client.get_attributes(&args[2], (&*OCR, &*COLOR, &*STOP))?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(
                        &serde_json::json!({"ocr": ocr, "color": color, "stop_requested": stopped.unwrap_or(false)})
                    )?
                );
            }
            _ => return Err(usage.into()),
        }
    }
    cache.close()?;
    Ok(())
}
