//! Controller: `serve` runs the Worker; the other commands are the user actions.
use dex_sdk::*;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use translation_service::*;

fn usage() -> ! {
    eprintln!(
        "usage: translation-service [--server HOST:PORT] <command>\n\
         \x20 serve                                         run the Worker (blocks)\n\
         \x20 submit <customer> <document> <language>       submit a document, prints its number\n\
         \x20 status <number>                               translation + submission state\n\
         \x20 accounts                                      waiting/running per account\n\
         \x20 close <1-4|account-N>                         close an account's intake"
    );
    std::process::exit(2)
}

fn main() {
    tracing_subscriber::fmt().init();
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    if args.first().map(|a| a == "--server").unwrap_or(false) {
        args.remove(0);
        server = args.remove(0);
    }
    if args.is_empty() {
        usage();
    }
    let cache_dir = std::env::var("DEX_CACHE_DIR").unwrap_or_else(|_| format!("{}/.dex-cache-{}", std::env::temp_dir().display(), std::process::id()));
    let cache = Arc::new(
        BlobCache::open(BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000).expect("cache config"))
            .expect("open cache"),
    );
    let registry = create_registry().expect("register flows");
    let client = Arc::new(
        Client::try_new(registry.clone(), Arc::clone(&cache), ClientOptions::new().server_address(&server))
            .expect("client"),
    );
    match args[0].as_str() {
        "serve" => serve(registry, Arc::clone(&cache), client, &server),
        "submit" if args.len() == 4 => {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let number = format!("TR-{:x}{:x}", nanos, std::process::id());
            let ticket = Ticket {
                number: number.clone(),
                account: account_for_customer(&args[1]),
                customer_id: args[1].clone(),
                document_name: args[2].clone(),
                target_language: args[3].clone(),
                returns: 0,
            };
            client
                .start_flow_with_options(
                    &IntakeFlow::default(),
                    &intake_flow_id(&number),
                    Offer { ticket: ticket.clone(), attempt: 0 },
                    StartFlowOptions::new().request_id(format!("submit-{number}")),
                )
                .expect("submission accepted");
            println!("{number} (account {})", ticket.account);
        }
        "status" if args.len() == 2 => {
            let n = &args[1];
            match client.describe_flow(&intake_flow_id(n)) {
                Ok(i) => println!("submission: {:?}", i.status),
                Err(e) => println!("submission: {e}"),
            }
            match client.describe_flow(n) {
                Ok(i) => {
                    let job = client.get_attributes(n, (&VENDOR_JOB,)).ok().and_then(|t| t.0);
                    println!("translation: {:?} vendor_job={}", i.status, job.unwrap_or_default());
                }
                Err(_) => println!("translation: not started yet"),
            }
        }
        "accounts" => {
            for i in 1..=ACCOUNTS {
                let id = format!("account-{i}");
                let state = client.describe_flow(&id).map(|f| f.status);
                match (state, client.get_attributes(&id, (&STATS,))) {
                    (Ok(st), Ok((Some(s),))) => println!(
                        "{id}: waiting={} running={} {}",
                        s.waiting,
                        s.running,
                        if st == FlowStatus::Running { if s.closing { "closing" } else { "open" } } else { "shut down" }
                    ),
                    _ => println!("{id}: waiting=0 running=0 shut down"),
                }
            }
        }
        "close" if args.len() == 2 => {
            let id = if args[1].starts_with("account-") { args[1].clone() } else { format!("account-{}", args[1]) };
            match client.invoke_rpc_without_input(&id, CLOSE_INTAKE) {
                Ok(()) => println!("{id}: closing"),
                Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowNotFound { .. }) => {
                    println!("{id}: already shut down")
                }
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1)
                }
            }
        }
        _ => usage(),
    }
    let _ = cache.close();
}

fn serve(registry: Registry, cache: Arc<BlobCache>, client: Arc<Client>, server: &str) {
    set_client(client);
    let worker = Arc::new(
        Worker::try_new(
            registry,
            Arc::clone(&cache),
            WorkerOptions::new().server_address(server).pull(
                PullWorkerOptions::new().max_concurrent_tasks(240).reserved_rpc_tasks(16),
            ),
        )
        .expect("worker"),
    );
    let w = Arc::clone(&worker);
    let t = std::thread::spawn(move || w.start());
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered())
            .await
            .expect("registration timeout")
            .expect("registration");
    });
    println!("worker ready");
    if let Err(e) = t.join().expect("worker thread") {
        eprintln!("worker stopped: {e}");
    }
    let _ = cache.close();
}
