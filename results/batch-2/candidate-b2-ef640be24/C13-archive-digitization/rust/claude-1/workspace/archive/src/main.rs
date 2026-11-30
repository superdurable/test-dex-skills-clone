//! Minimal controller. Subcommands:
//!   worker                      run the Worker that executes digitizations
//!   start <collection> <boxes>  start a digitization (safe to repeat)
//!   stop <collection> [ocr|color]  stop one kind, or both when omitted
//!   status <collection>         show boxes done and early stops per kind
//! The Dex Server address comes from DEX_SERVER_ADDRESS (default 127.0.0.1:8801).

mod flow;
mod services;

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, IdReusePolicy, PullWorkerOptions, Registry, SdkError,
    SdkResult, StartFlowOptions, Worker, WorkerOptions,
};
use flow::*;

type AnyResult<T> = Result<T, Box<dyn std::error::Error>>;

fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(DigitizationFlow::default())
}

fn open_cache() -> AnyResult<Arc<BlobCache>> {
    let dir = std::env::temp_dir().join("archive-digitization-cache");
    Ok(Arc::new(BlobCache::open(BlobCacheConfig::new(dir, 64 * 1024 * 1024, 10_000)?)?))
}

fn server_address() -> String {
    std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string())
}

fn make_client(cache: &Arc<BlobCache>) -> AnyResult<Client> {
    Ok(Client::try_new(create_registry()?, Arc::clone(cache), ClientOptions::new().server_address(server_address()))?)
}

fn start_digitization(client: &Client, collection_id: &str, box_count: u32) -> AnyResult<()> {
    let flow_id = flow_id_for(collection_id);
    let options = StartFlowOptions::new()
        .request_id(format!("start-{flow_id}"))
        .ignore_already_started(true)
        .id_reuse_policy(IdReusePolicy::Disallow);
    let request = DigitizationRequest { collection_id: collection_id.to_string(), box_count };
    client.start_flow_with_options(&DigitizationFlow::default(), &flow_id, request, options)?;
    Ok(())
}

fn describe(name: &str, progress: Option<LaneProgress>, stop_requested: Option<bool>) -> String {
    match progress {
        None => format!("{name}: not started"),
        Some(p) => {
            let stopping = p.status == LaneStatus::Running && stop_requested == Some(true);
            let state = match p.status {
                LaneStatus::Running if stopping => "stopping (finishing current box)",
                LaneStatus::Running => "running",
                LaneStatus::Completed => "completed",
                LaneStatus::Stopped => "stopped early",
                LaneStatus::Failed => "failed",
            };
            format!("{name}: {}/{} boxes done, {state}", p.boxes_done, p.box_count)
        }
    }
}

fn main() -> AnyResult<()> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cache = open_cache()?;
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["worker"] => run_worker(cache),
        ["start", collection, boxes] => {
            start_digitization(&make_client(&cache)?, collection, boxes.parse()?)?;
            println!("started {}", flow_id_for(collection));
            Ok(())
        }
        ["stop", collection, rest @ ..] => {
            let kind = match rest {
                [] => None,
                ["ocr"] => Some(LaneKind::Ocr),
                ["color"] => Some(LaneKind::ColorCorrection),
                _ => return Err("kind must be ocr or color".into()),
            };
            let outcome =
                make_client(&cache)?.invoke_rpc(&flow_id_for(collection), STOP_DIGITIZATION, StopRequest { kind })?;
            println!("{outcome:?}");
            Ok(())
        }
        ["status", collection] => {
            let client = make_client(&cache)?;
            match client.get_attributes(
                &flow_id_for(collection),
                (&OCR_PROGRESS, &COLOR_PROGRESS, &OCR_STOP, &COLOR_STOP),
            ) {
                Ok((ocr, color, ocr_stop, color_stop)) => {
                    println!("{}\n{}", describe("text recognition", ocr, ocr_stop), describe("color correction", color, color_stop));
                    Ok(())
                }
                Err(SdkError::FlowNotFound { .. }) => Err("no such digitization".into()),
                Err(e) => Err(e.into()),
            }
        }
        _ => Err("usage: worker | start <collection> <boxes> | stop <collection> [ocr|color] | status <collection>".into()),
    }
}

fn run_worker(cache: Arc<BlobCache>) -> AnyResult<()> {
    let worker = Arc::new(Worker::try_new(
        create_registry()?,
        Arc::clone(&cache),
        WorkerOptions::new().server_address(server_address()).pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let running = Arc::clone(&worker);
    let handle = thread::spawn(move || running.start());
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    rt.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
    })??;
    println!("worker ready");
    rt.block_on(tokio::signal::ctrl_c())?;
    worker.stop();
    handle.join().expect("worker thread panicked")?;
    cache.close()?;
    Ok(())
}
