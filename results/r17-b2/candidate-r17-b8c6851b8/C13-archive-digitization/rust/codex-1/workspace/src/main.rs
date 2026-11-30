mod flow;
mod services;

use std::env;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use clap::{Parser, Subcommand};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, FlowConfig, FlowStatus, IdReusePolicy,
    PullWorkerOptions, Registry, RpcInvokeOptions, SdkError, StartFlowOptions, StepDurability,
    Worker, WorkerOptions,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use flow::{
    COLLECTION, COLOR, Collection, DigitizationFlow, OCR, Progress, REQUEST_STOP, STOP_REQUESTED,
};
use services::Services;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Parser)]
#[command(about = "Run and control a city archive digitization")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the Dex worker in the foreground
    Worker,
    /// Start OCR and color correction for a collection
    Start {
        collection_id: String,
        #[arg(value_parser = clap::value_parser!(u16).range(0..=2000))]
        total_boxes: u16,
    },
    /// Finish admitted boxes and stop admitting new ones
    Stop { collection_id: String },
    /// Read durable progress for both services
    Status { collection_id: String },
}

fn main() -> Result<()> {
    let command = Cli::parse().command;
    let server = env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache_root = Path::new(".archive-dex");
    fs::create_dir_all(cache_root)?;
    let cache_dir = tempfile::Builder::new()
        .prefix("cache-")
        .tempdir_in(cache_root)?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir.path(),
        64 * 1024 * 1024,
        10_000,
    )?)?);

    if let Command::Worker = command {
        let services = Services::new(&env::var("DEX_TEST_SERVICES_URL")?)?;
        let registry = Registry::new().register(DigitizationFlow::with_services(services))?;
        let worker = Worker::try_new(
            registry,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(&server)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
        )?;
        eprintln!(
            "Digitization worker PID {} connecting to {server}",
            std::process::id()
        );
        worker.start()?;
        cache.close()?;
        return Ok(());
    }

    let registry = Registry::new().register(DigitizationFlow::default())?;
    let client = Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&server),
    )?;
    let output = match command {
        Command::Worker => unreachable!(),
        Command::Start {
            collection_id,
            total_boxes,
        } => start(&client, collection_id, total_boxes),
        Command::Stop { collection_id } => stop(&client, &collection_id),
        Command::Status { collection_id } => status(&client, &collection_id),
    };
    drop(client);
    cache.close()?;
    println!("{}", serde_json::to_string_pretty(&output?)?);
    Ok(())
}

fn flow_id(collection_id: &str) -> Result<String> {
    if collection_id.trim().is_empty() {
        return Err("collection ID must contain a non-whitespace character".into());
    }
    let digest = Sha256::digest(collection_id.as_bytes());
    Ok(format!("archive-digitization-{digest:x}"))
}

fn start(client: &Client, collection_id: String, total_boxes: u16) -> Result<Value> {
    let flow_id = flow_id(&collection_id)?;
    let options = StartFlowOptions::new()
        .timeout(Duration::ZERO)
        .config_override(FlowConfig::new().step_durability(StepDurability::Sync))
        .id_reuse_policy(IdReusePolicy::Disallow)
        .request_id(format!("start-{total_boxes}"))
        .ignore_already_started(true)
        .initial_attribute(
            &COLLECTION,
            Collection {
                collection_id,
                total_boxes,
            },
        )
        .initial_attribute(&OCR, Progress::default())
        .initial_attribute(&COLOR, Progress::default())
        .initial_attribute(&STOP_REQUESTED, false);
    let run_id =
        client.start_flow_with_options(&DigitizationFlow::default(), &flow_id, (), options)?;
    Ok(json!({ "flow_id": flow_id, "run_id": run_id }))
}

fn stop(client: &Client, collection_id: &str) -> Result<Value> {
    let flow_id = flow_id(collection_id)?;
    let invoke = || {
        client.invoke_rpc_without_input_with_options(
            &flow_id,
            REQUEST_STOP,
            RpcInvokeOptions::new().request_id("request-stop"),
        )
    };
    let mut result = invoke();
    for delay_ms in [50, 100, 200, 400, 800] {
        if !matches!(result, Err(SdkError::RpcLockConflict { .. })) {
            break;
        }
        thread::sleep(Duration::from_millis(delay_ms));
        result = invoke();
    }
    let outcome = match result {
        Ok(()) => "stop_requested",
        Err(error @ (SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. })) => {
            let info = client.describe_flow(&flow_id)?;
            if info.status == FlowStatus::Running {
                return Err(error.into());
            }
            "already_ended"
        }
        Err(error) => return Err(error.into()),
    };
    Ok(json!({ "flow_id": flow_id, "outcome": outcome }))
}

fn status(client: &Client, collection_id: &str) -> Result<Value> {
    let flow_id = flow_id(collection_id)?;
    let info = client.describe_flow(&flow_id)?;
    let (collection, ocr, color, stop_requested) = client.get_flow_run_attributes(
        &flow_id,
        &info.run_id,
        (&*COLLECTION, &*OCR, &*COLOR, &*STOP_REQUESTED),
    )?;
    let (Some(collection), Some(ocr), Some(color), Some(stop_requested)) =
        (collection, ocr, color, stop_requested)
    else {
        return Err("digitization is missing its initial attributes".into());
    };
    let status = match info.status {
        FlowStatus::Running => "running",
        FlowStatus::Completed => "completed",
        FlowStatus::Failed => "failed",
        FlowStatus::Canceled => "canceled",
        FlowStatus::Terminated => "terminated",
        FlowStatus::ServerSideTimeoutInternalOnly => "timed_out",
    };
    Ok(json!({
        "flow_id": flow_id,
        "run_id": info.run_id,
        "collection_id": collection.collection_id,
        "total_boxes": collection.total_boxes,
        "status": status,
        "stop_requested": stop_requested,
        "ocr": ocr,
        "color_correction": color,
    }))
}
