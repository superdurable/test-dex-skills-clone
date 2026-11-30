mod account;
mod submission;
mod translation;

use std::{path::PathBuf, sync::Arc, thread, time::Duration};

use anyhow::{Context as _, Result, ensure};
use clap::{Parser, Subcommand};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry,
    RpcInvokeOptions, SdkError, SdkResult, Worker, WorkerOptions,
};
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

#[derive(Parser)]
#[command(about = "Run the Dex translation worker or operate translation jobs")]
struct Options {
    #[arg(
        long,
        global = true,
        help = "Dex server address; defaults to DEX_SERVER_ADDRESS or 127.0.0.1:8801"
    )]
    dex_address: Option<String>,
    #[command(subcommand)]
    action: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Keep a pull Worker running to process submissions and translations.
    Worker,
    /// Accept a document durably and return its submission number.
    Submit {
        customer_id: String,
        document_name: String,
        target_language: String,
    },
    /// Look up the translation number and account for a submission.
    Submission { submission_number: String },
    /// Look up a translation's attempt, status, and vendor result.
    Translation { translation_number: String },
    /// Request that a translation stop.
    Stop { translation_number: String },
    /// Retry a failed or stopped translation by its existing number.
    Retry { translation_number: String },
    /// Read the waiting and running counts for all four accounts.
    Accounts,
    /// Close the current intake of one account.
    Close { account: String },
}

fn registry(dependencies: Option<(Arc<Client>, translation::Vendor)>) -> SdkResult<Registry> {
    let (submission, translation) = if let Some((client, vendor)) = dependencies {
        (
            submission::SubmissionFlow::new(Arc::clone(&client)),
            translation::TranslationFlow::new(client, vendor),
        )
    } else {
        (
            submission::SubmissionFlow::default(),
            translation::TranslationFlow::default(),
        )
    };
    Registry::new()
        .register(account::VendorAccountFlow::default())?
        .register(submission)?
        .register(translation)
}

fn outputs(value: impl Serialize) -> Result<()> {
    println!("{}", serde_json::to_string(&value)?);
    Ok(())
}

fn main() -> Result<()> {
    let options = Options::parse();
    let address = options.dex_address.unwrap_or_else(|| {
        std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_owned())
    });
    let cache_dir = PathBuf::from(".local/blob-cache").join(Uuid::new_v4().to_string());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        &cache_dir,
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let client = Arc::new(Client::try_new(
        registry(None)?,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&address),
    )?);

    let result = match options.action {
        Command::Worker => run_worker(Arc::clone(&client), Arc::clone(&cache), &address),
        command => control(&client, command),
    };
    drop(client);
    let close = cache.close();
    drop(cache);
    let cleanup = std::fs::remove_dir_all(&cache_dir);
    result?;
    close?;
    match cleanup {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

fn control(client: &Client, command: Command) -> Result<()> {
    match command {
        Command::Worker => unreachable!(),
        Command::Submit {
            customer_id,
            document_name,
            target_language,
        } => {
            for (name, value) in [
                ("customer_id", &customer_id),
                ("document_name", &document_name),
                ("target_language", &target_language),
            ] {
                ensure!(!value.trim().is_empty(), "{name} must be nonempty");
            }
            outputs(submission::submit(
                client,
                submission::Document {
                    customer_id,
                    document_name,
                    target_language,
                },
                &Uuid::new_v4().to_string(),
            )?)
        }
        Command::Submission { submission_number } => {
            let id = submission_number
                .strip_prefix("S-")
                .context("expected a submission number")?;
            let receipt = match client.get_attributes(&submission_number, (&*submission::RECEIPT,))
            {
                Ok((Some(receipt),)) => receipt,
                Ok((None,)) | Err(SdkError::FlowNotFound { .. }) => {
                    let (work,) =
                        client.get_attributes(&format!("T-{id}"), (&*translation::WORK,))?;
                    work.context("submission not found")?.receipt
                }
                Err(error) => return Err(error.into()),
            };
            outputs(receipt)
        }
        Command::Translation { translation_number } => {
            let (work, progress, stop_requested) = client.get_attributes(
                &translation_number,
                (
                    &*translation::WORK,
                    &*translation::PROGRESS,
                    &*translation::STOP_REQUESTED,
                ),
            )?;
            outputs(json!({
                "work": work.context("translation not found")?,
                "progress": progress.context("translation progress unavailable")?,
                "stop_requested": stop_requested.unwrap_or(false),
            }))
        }
        Command::Stop { translation_number } => {
            let request = request_options();
            outputs(on_lock_conflict(|| {
                client.invoke_rpc_without_input_with_options(
                    &translation_number,
                    translation::STOP,
                    request.clone(),
                )
            })?)
        }
        Command::Retry { translation_number } => {
            let request = request_options();
            outputs(on_lock_conflict(|| {
                client.invoke_rpc_without_input_with_options(
                    &translation_number,
                    translation::RETRY,
                    request.clone(),
                )
            })?)
        }
        Command::Accounts => {
            let statuses: SdkResult<Vec<_>> = account::ACCOUNTS
                .iter()
                .map(|name| account::status(client, name))
                .collect();
            outputs(statuses?)
        }
        Command::Close { account } => {
            ensure!(
                account::ACCOUNTS.contains(&account.as_str()),
                "unknown vendor account"
            );
            account::ensure(client, &account)?;
            let request = request_options();
            outputs(on_lock_conflict(|| {
                client.invoke_rpc_without_input_with_options(
                    &account,
                    account::CLOSE,
                    request.clone(),
                )
            })?)
        }
    }
}

fn request_options() -> RpcInvokeOptions {
    RpcInvokeOptions::new().request_id(Uuid::new_v4().to_string())
}

fn on_lock_conflict<T>(mut call: impl FnMut() -> SdkResult<T>) -> SdkResult<T> {
    for attempt in 1..=20 {
        match call() {
            Err(SdkError::RpcLockConflict { .. }) => {
                thread::sleep(Duration::from_millis(10 * attempt));
            }
            result => return result,
        }
    }
    call()
}

fn run_worker(client: Arc<Client>, cache: Arc<BlobCache>, address: &str) -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let base_url = std::env::var("DEX_TEST_SERVICES_URL").context("set DEX_TEST_SERVICES_URL")?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let vendor = translation::Vendor::new(&base_url, runtime.handle().clone())?;
    let worker = Arc::new(Worker::try_new(
        registry(Some((Arc::clone(&client), vendor)))?,
        cache,
        WorkerOptions::new().server_address(address).pull(
            PullWorkerOptions::new()
                .max_concurrent_tasks(160)
                .min_open_slots(16)
                .reserved_rpc_tasks(8),
        ),
    )?);
    let running_worker = Arc::clone(&worker);
    let (finished_tx, mut finished_rx) = tokio::sync::oneshot::channel();
    let worker_thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = finished_tx.send(());
        result
    });
    let result = (|| -> Result<()> {
        runtime.block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;
            Ok::<_, anyhow::Error>(())
        })?;
        for account in account::ACCOUNTS {
            account::ensure(&client, account)?;
        }
        tracing::info!(address, "translation worker ready");
        runtime.block_on(async {
            use tokio::signal::unix::{SignalKind, signal};
            let mut term = signal(SignalKind::terminate())?;
            tokio::select! {
                result = tokio::signal::ctrl_c() => result?,
                _ = term.recv() => {},
                _ = &mut finished_rx => {},
            }
            Ok(())
        })
    })();
    worker.stop();
    worker_thread
        .join()
        .map_err(|_| anyhow::anyhow!("worker thread panicked"))??;
    result
}
