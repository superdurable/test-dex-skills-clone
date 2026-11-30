mod flow;
mod services;

use std::{env, path::PathBuf, sync::Arc, thread, time::Duration};

use anyhow::{Context, Result, anyhow, ensure};
use clap::{Parser, Subcommand};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, IdReusePolicy, PullWorkerOptions, Registry,
    RpcInvokeOptions, SdkError, StartFlowOptions, Worker, WorkerOptions,
};
use serde_json::json;

use crate::{
    flow::{
        COLLECTION, COLOR, Collection, Digitization, OCR, OUTCOME, REQUEST_STOP, STOP_REQUESTED,
    },
    services::Services,
};

const CITY_FLOW_ID: &str = "city-archive-digitization";

#[derive(Parser)]
#[command(about = "Run and control the city archive digitization flow")]
struct Cli {
    #[arg(long, env = "DEX_SERVER_ADDRESS", default_value = "127.0.0.1:8801")]
    dex_address: String,
    #[arg(long, env = "ARCHIVE_CACHE_DIR", default_value = ".local/blob-cache")]
    cache_dir: PathBuf,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the Dex Worker.
    Worker,
    /// Start a collection and return its run ID.
    Start {
        collection_id: String,
        #[arg(value_parser = clap::value_parser!(u32).range(0..=2000))]
        box_count: u32,
        /// Shorten the cooldown for the accelerated test services only.
        #[arg(long, value_parser = clap::value_parser!(u64).range(1..=60))]
        test_cooldown_seconds: Option<u64>,
    },
    /// Ask the indicated run to drain its admitted boxes and end.
    Stop { run_id: String },
    /// Read committed state for the current or most recent digitization.
    Status,
}

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let cli = Cli::parse();
    let (cache_path, _controller_cache) = if matches!(cli.command, Command::Worker) {
        (cli.cache_dir.join("worker"), None)
    } else {
        std::fs::create_dir_all(&cli.cache_dir)?;
        let directory = tempfile::tempdir_in(&cli.cache_dir)?;
        (directory.path().to_owned(), Some(directory))
    };
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_path,
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let result = run(cli.command, &cli.dex_address, Arc::clone(&cache));
    let closed = cache.close();
    result?;
    Ok(closed?)
}

fn run(command: Command, address: &str, cache: Arc<BlobCache>) -> Result<()> {
    if matches!(command, Command::Worker) {
        let url = env::var("DEX_TEST_SERVICES_URL").context("Set DEX_TEST_SERVICES_URL")?;
        return run_worker(address, cache, Services::new(&url)?);
    }

    let registry = Registry::new().register(Digitization::default())?;
    let client = Client::try_new(
        registry,
        cache,
        ClientOptions::new().server_address(address),
    )?;
    let result = match command {
        Command::Worker => unreachable!(),
        Command::Start {
            collection_id,
            box_count,
            test_cooldown_seconds,
        } => {
            ensure!(
                !collection_id.trim().is_empty() && collection_id.len() <= 128,
                "Collection ID must contain 1 to 128 bytes and cannot be blank"
            );
            let run_id = start(
                &client,
                Collection {
                    collection_id,
                    box_count,
                    cooldown_seconds: test_cooldown_seconds.unwrap_or(60),
                    wait_before_first_box: false,
                },
            )?;
            json!({"flow_id": CITY_FLOW_ID, "run_id": run_id})
        }
        Command::Stop { run_id } => {
            stop(&client, &run_id)?;
            json!({"run_id": run_id, "stop_requested": true})
        }
        Command::Status => {
            let (collection, stop_requested, ocr, color, outcome) = client.get_attributes(
                CITY_FLOW_ID,
                (&*COLLECTION, &*STOP_REQUESTED, &*OCR, &*COLOR, &*OUTCOME),
            )?;
            let collection = collection.context("No collection is recorded")?;
            json!({
                "collection_id": collection.collection_id,
                "box_count": collection.box_count,
                "stop_requested": stop_requested.unwrap_or_default(),
                "ended": outcome.is_some(),
                "ocr": ocr.unwrap_or_default(),
                "color_correction": color.unwrap_or_default(),
            })
        }
    };
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}

fn start(client: &Client, mut collection: Collection) -> Result<String> {
    let flow = Digitization::default();
    let request_id = format!(
        "start/{}/{}",
        collection.collection_id, collection.box_count
    );
    let options = |collection: &Collection, reuse| {
        StartFlowOptions::new()
            .timeout(Duration::ZERO)
            .id_reuse_policy(reuse)
            .request_id(&request_id)
            .ignore_already_started(true)
            .initial_attribute(&COLLECTION, collection.clone())
    };

    match client.start_flow_with_options(
        &flow,
        CITY_FLOW_ID,
        collection.clone(),
        options(&collection, IdReusePolicy::Disallow),
    ) {
        Ok(run_id) => Ok(run_id),
        Err(SdkError::FlowAlreadyStarted { .. }) => {
            collection.wait_before_first_box = true;
            let start_options = options(&collection, IdReusePolicy::AllowIfNotRunning);
            client
                .start_flow_with_options(&flow, CITY_FLOW_ID, collection, start_options)
                .context("Could not start the next collection while another digitization is active")
        }
        Err(error) => Err(error.into()),
    }
}

fn stop(client: &Client, run_id: &str) -> Result<()> {
    let options = RpcInvokeOptions::new().request_id(format!("stop/{run_id}"));
    for attempt in 0..20 {
        match client.invoke_rpc_with_options(
            CITY_FLOW_ID,
            REQUEST_STOP,
            run_id.to_owned(),
            options.clone(),
        ) {
            Ok(true) => return Ok(()),
            Ok(false) => {
                return Err(anyhow!(
                    "Run {run_id} is no longer the current digitization"
                ));
            }
            Err(SdkError::RpcLockConflict { .. }) if attempt < 19 => {
                thread::sleep(Duration::from_millis(100));
            }
            Err(error) => return Err(error.into()),
        }
    }
    unreachable!("the final attempt returns its result")
}

fn run_worker(address: &str, cache: Arc<BlobCache>, services: Services) -> Result<()> {
    let registry = Registry::new().register(Digitization::with_services(services))?;
    let worker = Arc::new(Worker::try_new(
        registry,
        cache,
        WorkerOptions::new().server_address(address).pull(
            PullWorkerOptions::new()
                .max_concurrent_tasks(6)
                .min_open_slots(4)
                .reserved_rpc_tasks(1)
                .stop_drain_timeout(Duration::from_secs(23 * 60)),
        ),
    )?);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let mut terminate = {
        let _guard = runtime.enter();
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?
    };
    let running_worker = Arc::clone(&worker);
    let (exited, exit) = tokio::sync::oneshot::channel();
    let thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = exited.send(());
        result
    });

    let result: Result<()> = runtime.block_on(async {
        tokio::select! {
            result = async {
                tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;
                eprintln!("Worker ready on Dex at {address}");
                std::future::pending::<Result<()>>().await
            } => result,
            _ = terminate.recv() => Ok(()),
            result = tokio::signal::ctrl_c() => Ok(result?),
            _ = exit => Ok(()),
        }
    });
    worker.stop();
    let worker_result = thread.join().map_err(|_| anyhow!("Worker panicked"))?;
    result?;
    Ok(worker_result?)
}
