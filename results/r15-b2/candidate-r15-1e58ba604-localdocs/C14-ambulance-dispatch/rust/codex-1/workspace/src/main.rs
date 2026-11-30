mod incident;
mod services;

use std::{path::Path, process::ExitCode, sync::Arc, thread, time::Duration};

use anyhow::{Context as _, Result, ensure};
use clap::{Parser, Subcommand};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, FlowStatus, IdReusePolicy,
    PullWorkerOptions, StartFlowOptions, Worker, WorkerOptions,
};
use serde_json::{Value, json};
use tokio::signal::unix::{SignalKind, signal};

use crate::{
    incident::{
        AmbulanceDispatchFlow, CREW_SLOTS, DISPATCHES, INCIDENT, Incident, LOCATION, SELECTION,
        flow_id, registry,
    },
    services::Services,
};

#[derive(Parser)]
#[command(about = "Run or inspect ambulance dispatch incidents on Dex")]
struct Cli {
    /// Dex gRPC server address, or set DEX_SERVER_ADDRESS.
    #[arg(long, global = true)]
    dex_address: Option<String>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the pull worker in the foreground.
    Worker,
    /// Open an incident and start automatic dispatch.
    Start {
        incident_number: String,
        address: String,
    },
    /// Read an incident's committed dispatch state.
    Status { incident_number: String },
    /// Wait for a terminal result, then print the same state as status.
    Wait {
        incident_number: String,
        #[arg(long, default_value_t = 3600, value_parser = clap::value_parser!(u64).range(1..=86400))]
        seconds: u64,
    },
}

fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();
    match run(Cli::parse()) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("{error:#}");
            ExitCode::FAILURE
        }
    }
}

fn run(cli: Cli) -> Result<ExitCode> {
    let address = cli
        .dex_address
        .or_else(|| std::env::var("DEX_SERVER_ADDRESS").ok())
        .unwrap_or_else(|| "127.0.0.1:8801".to_owned());

    if matches!(cli.command, Command::Worker) {
        run_worker(&address)?;
        return Ok(ExitCode::SUCCESS);
    }

    let flow = AmbulanceDispatchFlow::new(Services::default());
    let (_cache_dir, cache) = open_cache()?;
    let client = Client::try_new(
        registry(flow.clone())?,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&address),
    )?;
    let result = run_controller(cli.command, &client, &flow);
    drop(client);
    let close_result = cache.close();
    let code = result?;
    close_result?;
    Ok(code)
}

fn open_cache() -> Result<(tempfile::TempDir, Arc<BlobCache>)> {
    let parent = Path::new(".dex-cache");
    std::fs::create_dir_all(parent)?;
    let dir = tempfile::tempdir_in(parent)?;
    let cache = BlobCache::open(BlobCacheConfig::new(
        dir.path().to_owned(),
        64 * 1024 * 1024,
        10_000,
    )?)?;
    Ok((dir, Arc::new(cache)))
}

fn run_controller(
    command: Command,
    client: &Client,
    flow: &AmbulanceDispatchFlow,
) -> Result<ExitCode> {
    match command {
        Command::Start {
            incident_number,
            address,
        } => {
            ensure!(
                !incident_number.trim().is_empty(),
                "incident number is required"
            );
            ensure!(!address.trim().is_empty(), "address is required");
            let id = flow_id(&incident_number);
            let incident = Incident {
                incident_number,
                address,
            };
            let run_id = client.start_flow_with_options(
                flow,
                &id,
                incident,
                StartFlowOptions::new().id_reuse_policy(IdReusePolicy::Disallow),
            )?;
            print_json(&json!({ "flow_id": id, "run_id": run_id }))?;
        }
        Command::Status { incident_number } => {
            let id = flow_id(&incident_number);
            let info = client.describe_flow(&id)?;
            let terminal = if info.status == FlowStatus::Running {
                None
            } else {
                Some(client.wait_for_flow_with_timeout(&id, Duration::from_secs(5))?)
            };
            let error = terminal.as_ref().and_then(|result| result.error_message());
            print_json(&read_state(
                client,
                &incident_number,
                &id,
                &info.run_id,
                info.status,
                error,
            )?)?;
        }
        Command::Wait {
            incident_number,
            seconds,
        } => {
            let id = flow_id(&incident_number);
            let terminal = client.wait_for_flow_with_timeout(&id, Duration::from_secs(seconds))?;
            let info = client.describe_flow(&id)?;
            print_json(&read_state(
                client,
                &incident_number,
                &id,
                &info.run_id,
                terminal.status(),
                terminal.error_message(),
            )?)?;
            if terminal.status() != FlowStatus::Completed {
                return Ok(ExitCode::FAILURE);
            }
        }
        Command::Worker => unreachable!("the worker is handled before creating a controller"),
    }
    Ok(ExitCode::SUCCESS)
}

fn read_state(
    client: &Client,
    incident_number: &str,
    id: &str,
    run_id: &str,
    status: FlowStatus,
    error: Option<&str>,
) -> Result<Value> {
    let (incident, location, selection, first, second) = client.get_attributes(
        id,
        (
            &*INCIDENT,
            &*LOCATION,
            &*SELECTION,
            &DISPATCHES.instance(CREW_SLOTS[0]),
            &DISPATCHES.instance(CREW_SLOTS[1]),
        ),
    )?;
    let selected_crews: Vec<_> = selection
        .unwrap_or_default()
        .into_iter()
        .zip([first, second])
        .map(|(plan, outcome)| {
            json!({
                "crew": plan.crew,
                "reference": plan.reference,
                "dispatch": outcome,
            })
        })
        .collect();
    Ok(json!({
        "flow_id": id,
        "run_id": run_id,
        "status": format!("{status:?}").to_ascii_lowercase(),
        "incident_number": incident_number,
        "address": incident.map(|incident| incident.address),
        "location": location,
        "selected_crews": selected_crews,
        "error": error,
    }))
}

fn print_json(value: &Value) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

fn run_worker(address: &str) -> Result<()> {
    let flow = AmbulanceDispatchFlow::new(Services::from_env()?);
    let (_cache_dir, cache) = open_cache()?;
    let worker = Arc::new(Worker::try_new(
        registry(flow)?,
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
    )?);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let (mut interrupt, mut terminate) = {
        let _guard = runtime.enter();
        (
            signal(SignalKind::interrupt())?,
            signal(SignalKind::terminate())?,
        )
    };
    let running_worker = Arc::clone(&worker);
    let (finished_tx, mut finished_rx) = tokio::sync::oneshot::channel();
    let handle = thread::spawn(move || {
        let result = running_worker.start();
        let _ = finished_tx.send(());
        result
    });
    let result = runtime.block_on(async {
        tokio::select! {
            result = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()) => {
                result.context("timed out waiting for Dex pull-worker registration")??;
            }
            _ = &mut finished_rx => return Ok(()),
            _ = interrupt.recv() => return Ok(()),
            _ = terminate.recv() => return Ok(()),
        }
        eprintln!("Worker registered with Dex at {address}");
        tokio::select! {
            _ = &mut finished_rx => {}
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
        }
        Ok::<_, anyhow::Error>(())
    });
    worker.stop();
    let worker_result = handle
        .join()
        .map_err(|_| anyhow::anyhow!("Dex worker thread panicked"));
    let close_result = cache.close();
    worker_result??;
    result?;
    close_result?;
    Ok(())
}
