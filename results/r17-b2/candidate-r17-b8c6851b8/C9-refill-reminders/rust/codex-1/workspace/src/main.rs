mod reminder;
mod sms;

use std::{
    env,
    error::Error,
    fs,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use clap::{Parser, Subcommand};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, GrpcCode, PullWorkerOptions, Registry,
    RpcInvokeOptions, SdkError, StartFlowOptions, Worker, WorkerOptions,
};
use serde::Serialize;
use sha2::{Digest, Sha256};

use reminder::{
    END_REMINDERS, EndReason, PrescriptionFill, PrescriptionReminderFlow, ReminderStatus, STATUS,
};
use sms::SmsGateway;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Parser)]
#[command(about = "Run the Dex reminder Worker or manage one prescription fill")]
struct Args {
    #[arg(
        long,
        env = "DEX_ADDRESS",
        default_value = "127.0.0.1:8801",
        global = true
    )]
    dex_address: String,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run a pull Worker until interrupted.
    Worker,
    /// Start reminders for a unique prescription fill.
    Start {
        fill_id: String,
        #[arg(allow_hyphen_values = true)]
        phone_number: String,
        #[arg(allow_hyphen_values = true)]
        chosen_time: String,
    },
    /// Record a refill and end reminders.
    Refill { fill_id: String },
    /// Record a STOP reply and end reminders.
    Stop { fill_id: String },
    /// Read the current reminder state as JSON.
    Status { fill_id: String },
}

fn main() -> Result<()> {
    let args = Args::parse();
    let gateway = SmsGateway::new(&env::var("DEX_TEST_SERVICES_URL")?)?;
    let flow = PrescriptionReminderFlow::new(gateway.clone());
    let registry = Registry::new().register(flow)?;
    fs::create_dir_all(".runtime")?;
    let cache_dir = tempfile::tempdir_in(".runtime")?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir.path().to_path_buf(),
        64 * 1024 * 1024,
        1_000,
    )?)?);

    let result = match args.command {
        Command::Worker => run_worker(&args.dex_address, registry, Arc::clone(&cache)),
        command => {
            let client = Client::try_new(
                registry,
                Arc::clone(&cache),
                ClientOptions::new().server_address(args.dex_address),
            )?;
            run_controller(&client, &PrescriptionReminderFlow::new(gateway), command)
        }
    };
    let closed = cache.close();
    result?;
    closed?;
    Ok(())
}

fn run_controller(
    client: &Client,
    flow: &PrescriptionReminderFlow,
    command: Command,
) -> Result<()> {
    match command {
        Command::Start {
            fill_id,
            phone_number,
            chosen_time,
        } => {
            let flow_id = flow_id(&fill_id)?;
            if phone_number.trim().is_empty() {
                return Err("phone number must be nonempty".into());
            }
            let request = serde_json::to_vec(&(&phone_number, &chosen_time))?;
            let request_id = format!("fill-{:x}", Sha256::digest(request));
            let options = StartFlowOptions::new()
                .request_id(request_id)
                .ignore_already_started(true)
                .initial_attribute(&STATUS, ReminderStatus::from_chosen_time(&chosen_time));
            let run_id = client.start_flow_with_options(
                flow,
                &flow_id,
                PrescriptionFill { phone_number },
                options,
            )?;
            print_json(&serde_json::json!({ "flow_id": flow_id, "run_id": run_id }))
        }
        Command::Refill { fill_id } => {
            end_reminders(client, &fill_id, EndReason::Refilled, "refill")
        }
        Command::Stop { fill_id } => end_reminders(client, &fill_id, EndReason::Stop, "stop"),
        Command::Status { fill_id } => {
            let (status,) = client.get_attributes(&flow_id(&fill_id)?, (&*STATUS,))?;
            print_json(&status.ok_or("reminder status is missing")?)
        }
        Command::Worker => unreachable!("worker is handled by main"),
    }
}

fn end_reminders(
    client: &Client,
    fill_id: &str,
    reason: EndReason,
    request_id: &str,
) -> Result<()> {
    let flow_id = flow_id(fill_id)?;
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut backoff = Duration::from_millis(50);
    loop {
        match client.invoke_rpc_with_options(
            &flow_id,
            END_REMINDERS,
            reason,
            RpcInvokeOptions::new().request_id(request_id),
        ) {
            Ok(status) => return print_json(&status),
            Err(error) if retryable_end_error(&error) && Instant::now() + backoff < deadline => {
                thread::sleep(backoff);
                backoff = (backoff * 2).min(Duration::from_secs(1));
            }
            Err(error) => return Err(error.into()),
        }
    }
}

fn retryable_end_error(error: &SdkError) -> bool {
    matches!(
        error,
        SdkError::RpcLockConflict { .. } | SdkError::RequestTimeout { .. }
    ) || error.service_error().is_some_and(|error| {
        matches!(
            error.code(),
            GrpcCode::Unavailable | GrpcCode::DeadlineExceeded
        )
    })
}

fn flow_id(fill_id: &str) -> Result<String> {
    if fill_id.trim().is_empty() {
        return Err("fill ID must be nonempty".into());
    }
    Ok(format!("prescription-fill-{fill_id}"))
}

fn print_json(value: &impl Serialize) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

fn run_worker(address: &str, registry: Registry, cache: Arc<BlobCache>) -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let worker = Arc::new(Worker::try_new(
        registry,
        cache,
        WorkerOptions::new().server_address(address).pull(
            PullWorkerOptions::new()
                .max_concurrent_tasks(16)
                .reserved_rpc_tasks(2),
        ),
    )?);
    let mut terminate = {
        let _runtime = runtime.enter();
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?
    };

    let (done_tx, mut done_rx) = tokio::sync::oneshot::channel();
    let running_worker = Arc::clone(&worker);
    let handle = thread::spawn(move || {
        let result = running_worker.start();
        let _ = done_tx.send(());
        result
    });

    let result: Result<()> = runtime.block_on(async {
        tokio::select! {
            ready = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()) => {
                ready??;
                eprintln!("Reminder Worker ready on {address} (PID {})", std::process::id());
                tokio::select! {
                    signal = tokio::signal::ctrl_c() => signal?,
                    _ = terminate.recv() => {},
                    _ = &mut done_rx => return Err("reminder Worker exited unexpectedly".into()),
                }
            }
            _ = &mut done_rx => return Err("reminder Worker exited before registering".into()),
            _ = terminate.recv() => {},
        }
        Ok(())
    });

    worker.stop();
    handle.join().map_err(|_| "reminder Worker panicked")??;
    result
}
