mod account;
mod translation;

use std::{
    env,
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::Duration,
};

use account::{
    ACCOUNT_STATE, ACCOUNTS, AccountState, AccountView, CLOSE_INTAKE, VendorAccountFlow,
};
use anyhow::{Context as _, Result, anyhow, bail, ensure};
use clap::{Parser, Subcommand};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, FlowInfo, FlowStatus, GrpcCode,
    HandlerError, IdReusePolicy, PullWorkerOptions, Registry, RpcInvokeOptions, SdkError,
    SdkResult, Worker, WorkerOptions,
};
use serde::Serialize;
use translation::{
    DOCUMENT, Document, STATUS, STOP_REQUESTED, STOP_TRANSLATION, TranslationFlow,
    TranslationStatus, Vendor, start_options,
};
use uuid::Uuid;

#[derive(Parser)]
#[command(about = "Run and operate the Dex translation service")]
struct Args {
    /// Dex gRPC address. Defaults to DEX_SERVER_ADDRESS or 127.0.0.1:8801.
    #[arg(long, global = true)]
    dex_address: Option<String>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Start the Dex Worker. Set DEX_TEST_SERVICES_URL to the vendor base URL.
    Worker,
    /// Submit a document and receive its submission and translation numbers.
    Submit {
        customer_id: String,
        document_name: String,
        target_language: String,
    },
    /// Look up the submission by its customer-facing number.
    Submission { submission_number: String },
    /// Look up a translation by its operator-facing number.
    Translation { translation_number: String },
    /// Retry a failed or stopped translation under the same number.
    Retry { translation_number: String },
    /// Stop a translation by number.
    Stop { translation_number: String },
    /// Stop starting translations on this account and drain the running calls.
    Close { account: String },
    /// Read intake state and counts for one account.
    Account { account: String },
    /// Read intake state and counts for all four accounts.
    Accounts,
}

fn registry(client: Option<Arc<Client>>, vendor: Option<Arc<Vendor>>) -> SdkResult<Registry> {
    Registry::new()
        .register(VendorAccountFlow::new(client.clone()))?
        .register(TranslationFlow::new(client, vendor))
}

fn missing_worker_dependency() -> HandlerError {
    HandlerError::new("WorkerConfiguration", "A Worker dependency is missing")
}

fn retryable(error: &SdkError) -> bool {
    matches!(
        error,
        SdkError::RpcLockConflict { .. }
            | SdkError::RequestTimeout { .. }
            | SdkError::FlowClosing { .. }
    ) || error.service_error().is_some_and(|service| {
        matches!(
            service.code(),
            GrpcCode::Unavailable
                | GrpcCode::DeadlineExceeded
                | GrpcCode::Aborted
                | GrpcCode::ResourceExhausted
        )
    })
}

fn with_retry<T>(mut call: impl FnMut() -> SdkResult<T>) -> SdkResult<T> {
    for attempt in 0..6 {
        match call() {
            Err(error) if retryable(&error) => {
                thread::sleep(Duration::from_millis(20 << attempt));
            }
            result => return result,
        }
    }
    call()
}

fn open_cache(path: &Path) -> Result<Arc<BlobCache>> {
    Ok(Arc::new(BlobCache::open(BlobCacheConfig::new(
        path.to_path_buf(),
        64 * 1024 * 1024,
        10_000,
    )?)?))
}

fn run_worker(address: &str, client: Arc<Client>, cache: Arc<BlobCache>) -> Result<()> {
    let base = env::var("DEX_TEST_SERVICES_URL").context("set DEX_TEST_SERVICES_URL")?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let vendor = Arc::new(Vendor::new(&base, runtime.handle().clone())?);
    let worker = Arc::new(Worker::try_new(
        registry(Some(client), Some(vendor))?,
        cache,
        WorkerOptions::new().server_address(address).pull(
            PullWorkerOptions::new()
                .max_concurrent_tasks(144)
                .stop_drain_timeout(Duration::from_secs(10))
                .reserved_rpc_tasks(16),
        ),
    )?);
    let running_worker = Arc::clone(&worker);
    let (exited, mut worker_exit) = tokio::sync::oneshot::channel();
    let thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = exited.send(());
        result
    });

    let result = runtime.block_on(async {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered())
            .await
            .context("Dex Worker registration timed out")??;
        eprintln!(
            "Translation Worker ready on Dex {address} (PID {})",
            std::process::id()
        );
        tokio::select! {
            result = tokio::signal::ctrl_c() => result?,
            _ = term.recv() => {},
            _ = &mut worker_exit => bail!("Dex Worker exited"),
        }
        Ok(())
    });
    worker.stop();
    thread
        .join()
        .map_err(|_| anyhow!("Dex Worker panicked"))??;
    result
}

fn validate_account(account: &str) -> Result<()> {
    ensure!(
        ACCOUNTS.contains(&account),
        "expected account-1, account-2, account-3 or account-4"
    );
    Ok(())
}

fn account_view(client: &Client, account: &str) -> Result<AccountView> {
    validate_account(account)?;
    let state = match client.get_attributes(account, (&*ACCOUNT_STATE,)) {
        Ok((state,)) => state.unwrap_or_default(),
        Err(SdkError::FlowNotFound { .. }) => AccountState::default(),
        Err(error) => return Err(error.into()),
    };
    Ok(state.view(account))
}

#[derive(Serialize)]
struct SubmissionReceipt {
    submission_number: String,
    translation_number: String,
    account: String,
    run_id: String,
}

#[derive(Serialize)]
struct TranslationView {
    translation_number: String,
    run_id: String,
    #[serde(flatten)]
    document: Document,
    #[serde(flatten)]
    status: TranslationStatus,
}

fn translation_number(number: &str, prefix: &str) -> Result<String> {
    let suffix = number
        .strip_prefix(prefix)
        .context("unexpected number prefix")?;
    Ok(format!(
        "T-{}",
        Uuid::parse_str(suffix).context("invalid number")?
    ))
}

fn get_translation(client: &Client, number: &str) -> Result<(FlowInfo, TranslationView)> {
    // The released SDK reads the latest run. Reconcile if a retry replaced
    // that run while this read was in progress.
    for _ in 0..4 {
        let flow = client.describe_flow(number)?;
        let (document, status, stop) =
            client.get_attributes(number, (&*DOCUMENT, &*STATUS, &*STOP_REQUESTED))?;
        if client.describe_flow(number)? != flow {
            continue;
        }
        let document = document.context("translation has no document")?;
        let mut status = status.context("translation has no status")?;
        if !status.is_terminal() {
            if flow.status != FlowStatus::Running {
                status = TranslationStatus::Failed {
                    error: format!("Dex run ended with status {:?}", flow.status),
                };
            } else if stop.unwrap_or(false) {
                status = TranslationStatus::Stopping;
            }
        }
        let view = TranslationView {
            translation_number: number.to_owned(),
            run_id: flow.run_id.clone(),
            document,
            status,
        };
        return Ok((flow, view));
    }
    bail!("translation changed during lookup")
}

fn print_json(value: &impl Serialize) -> Result<()> {
    println!("{}", serde_json::to_string(value)?);
    Ok(())
}

fn run_command(client: &Client, command: Command) -> Result<()> {
    match command {
        Command::Worker => unreachable!(),
        Command::Submit {
            customer_id,
            document_name,
            target_language,
        } => {
            ensure!(
                [&customer_id, &document_name, &target_language]
                    .iter()
                    .all(|value| !value.trim().is_empty()),
                "customer ID, document name, and target language must be non-empty"
            );
            let id = Uuid::new_v4();
            let number = format!("T-{id}");
            let document = Document {
                submission_number: format!("S-{id}"),
                account: account::for_customer(&customer_id).to_owned(),
                customer_id,
                document_name,
                target_language,
            };
            let run_id = with_retry(|| {
                client.start_flow_with_options(
                    &TranslationFlow::new(None, None),
                    &number,
                    (),
                    start_options(document.clone(), &format!("submit:{id}")),
                )
            })?;
            print_json(&SubmissionReceipt {
                submission_number: document.submission_number,
                translation_number: number,
                account: document.account,
                run_id,
            })
        }
        Command::Submission { submission_number } => {
            let (_, view) =
                get_translation(client, &translation_number(&submission_number, "S-")?)?;
            print_json(&view)
        }
        Command::Translation {
            translation_number: number,
        } => {
            let (_, view) = get_translation(client, &translation_number(&number, "T-")?)?;
            print_json(&view)
        }
        Command::Retry {
            translation_number: number,
        } => {
            let number = translation_number(&number, "T-")?;
            let (flow, view) = get_translation(client, &number)?;
            ensure!(
                flow.status != FlowStatus::Running
                    && matches!(
                        view.status,
                        TranslationStatus::Failed { .. } | TranslationStatus::Stopped
                    ),
                "translation can be retried after it has failed or stopped"
            );
            let request_id = format!("retry:{}", Uuid::new_v4());
            let run_id = with_retry(|| {
                client.start_flow_with_options(
                    &TranslationFlow::new(None, None),
                    &number,
                    (),
                    start_options(view.document.clone(), &request_id)
                        .id_reuse_policy(IdReusePolicy::AllowIfNotRunning),
                )
            })?;
            print_json(&SubmissionReceipt {
                submission_number: view.document.submission_number,
                translation_number: number,
                account: view.document.account,
                run_id,
            })
        }
        Command::Stop {
            translation_number: number,
        } => {
            let number = translation_number(&number, "T-")?;
            let flow = client.describe_flow(&number)?;
            let request_id = format!("stop:{}", Uuid::new_v4());
            let accepted = if flow.status == FlowStatus::Running {
                match with_retry(|| {
                    client.invoke_rpc_with_options(
                        &number,
                        STOP_TRANSLATION,
                        flow.run_id.clone(),
                        RpcInvokeOptions::new().request_id(&request_id),
                    )
                }) {
                    Ok(accepted) => accepted,
                    Err(SdkError::FlowNotActiveOrNotFound { .. }) => false,
                    Err(error) => return Err(error.into()),
                }
            } else {
                false
            };
            print_json(&serde_json::json!({
                "translation_number": number,
                "run_id": flow.run_id,
                "stop_requested": accepted,
            }))
        }
        Command::Close { account } => {
            validate_account(&account)?;
            with_retry(|| account::ensure_account(client, &account))?;
            let request_id = format!("close:{}", Uuid::new_v4());
            let state = with_retry(|| {
                client.invoke_rpc_with_options(
                    &account,
                    CLOSE_INTAKE,
                    (),
                    RpcInvokeOptions::new().request_id(&request_id),
                )
            })?;
            print_json(&state)
        }
        Command::Account { account } => print_json(&account_view(client, &account)?),
        Command::Accounts => {
            let views = ACCOUNTS
                .iter()
                .map(|account| account_view(client, account))
                .collect::<Result<Vec<_>>>()?;
            print_json(&views)
        }
    }
}

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    let args = Args::parse();
    let address = args
        .dex_address
        .or_else(|| env::var("DEX_SERVER_ADDRESS").ok())
        .unwrap_or_else(|| "127.0.0.1:8801".to_owned());
    let worker_mode = matches!(args.command, Command::Worker);
    let cache_path = PathBuf::from(".local").join(if worker_mode {
        format!("worker-cache-{}", std::process::id())
    } else {
        format!("controller-cache-{}", std::process::id())
    });
    let cache = open_cache(&cache_path)?;
    let result = (|| {
        let client = Arc::new(Client::try_new(
            registry(None, None)?,
            Arc::clone(&cache),
            ClientOptions::new().server_address(&address),
        )?);
        match args.command {
            Command::Worker => run_worker(&address, client, Arc::clone(&cache)),
            command => run_command(&client, command),
        }
    })();
    let closed = cache.close();
    if let Err(error) = std::fs::remove_dir_all(&cache_path)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(path = %cache_path.display(), %error, "Could not remove the disposable cache");
    }
    result?;
    Ok(closed?)
}
