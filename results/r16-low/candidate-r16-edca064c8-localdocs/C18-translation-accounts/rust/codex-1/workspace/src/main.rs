mod account;
mod model;
mod submission;
mod translation;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use anyhow::{Context as _, Result, bail};
use clap::{Parser, Subcommand};
use dex_sdk::*;
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use account::{ACCOUNT, Account, CLOSE_INTAKE, VendorAccountFlow};
use model::{ACCOUNTS, Document, Ticket, VENDOR_LIMIT, account_for};
use submission::{Offer, Phase, RETRY_TRANSLATION, SUBMISSION, Submission, SubmissionFlow};
use translation::{JOB_OUTCOME, STOP_REQUESTED, STOP_TRANSLATION, TranslationFlow, Vendor};

#[derive(Parser)]
#[command(about = "Run or control the Dex document translation service")]
struct Cli {
    #[arg(long, global = true)]
    dex_address: Option<String>,
    #[arg(long, global = true, default_value = ".local/cache")]
    cache_directory: PathBuf,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Start a Dex Worker and initialize the four durable account records.
    Worker,
    /// Submit a document and return its submission number as soon as Dex accepts it.
    Submit {
        customer_id: String,
        document_name: String,
        target_language: String,
        /// Supply a caller-generated S-UUID to safely repeat an uncertain request.
        #[arg(long)]
        submission_number: Option<String>,
    },
    /// Look up a submission by submission number.
    SubmissionStatus { submission_number: String },
    /// Look up a job by translation number.
    JobStatus { translation_number: String },
    /// Request a stop of an active translation.
    Stop { translation_number: String },
    /// Offer a failed or stopped job to its original account for another attempt.
    Retry { translation_number: String },
    /// Close intake and let the account's active translations settle.
    Close { account: String },
    /// Read waiting and running counts for all accounts or one named account.
    Accounts { account: Option<String> },
}

fn registry(client: Option<Arc<Client>>, vendor: Option<Vendor>) -> SdkResult<Registry> {
    Registry::new()
        .register(SubmissionFlow::new(client.clone()))?
        .register(VendorAccountFlow::new(client))?
        .register(TranslationFlow::new(vendor))
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let address = cli
        .dex_address
        .or_else(|| std::env::var("DEX_SERVER_ADDRESS").ok())
        .unwrap_or_else(|| "127.0.0.1:8801".into());

    std::fs::create_dir_all(&cli.cache_directory)?;
    let temporary_cache;
    let cache_path = if matches!(cli.command, Command::Worker) {
        cli.cache_directory.join("worker")
    } else {
        temporary_cache = tempfile::Builder::new()
            .prefix("controller-")
            .tempdir_in(&cli.cache_directory)?;
        temporary_cache.path().to_owned()
    };
    let cache = open_cache(&cache_path)?;
    let client = Arc::new(Client::try_new(
        registry(None, None)?,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&address),
    )?);

    let result = match cli.command {
        Command::Worker => run_worker(&address, Arc::clone(&cache), client),
        command => run_command(&client, command),
    };
    let closed = cache.close();
    result?;
    closed?;
    Ok(())
}

fn open_cache(path: &Path) -> Result<Arc<BlobCache>> {
    std::fs::create_dir_all(path)?;
    Ok(Arc::new(BlobCache::open(BlobCacheConfig::new(
        path.to_path_buf(),
        64 * 1024 * 1024,
        10_000,
    )?)?))
}

fn run_worker(address: &str, cache: Arc<BlobCache>, client: Arc<Client>) -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let base = std::env::var("DEX_TEST_SERVICES_URL").context("set DEX_TEST_SERVICES_URL")?;
    let endpoint = format!("{}/vendor/translations", base.trim_end_matches('/')).parse()?;
    let http = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(VENDOR_LIMIT + Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let worker = Arc::new(Worker::try_new(
        registry(Some(Arc::clone(&client)), Some(Vendor { endpoint, http }))?,
        cache,
        WorkerOptions::new().server_address(address).pull(
            PullWorkerOptions::new()
                .max_concurrent_tasks(160)
                .reserved_rpc_tasks(16)
                .stop_drain_timeout(Duration::from_secs(10)),
        ),
    )?);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let mut terminate = runtime.block_on(async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    })?;
    let running = Arc::clone(&worker);
    let (stopped, mut stopped_rx) = tokio::sync::oneshot::channel();
    let worker_thread = thread::spawn(move || {
        let result = running.start();
        let _ = stopped.send(());
        result
    });

    let result = (|| -> Result<()> {
        runtime.block_on(async {
            tokio::select! {
                result = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()) => {
                    result.context("Dex Worker registration timed out")??;
                    Ok(())
                }
                _ = &mut stopped_rx => bail!("Dex Worker exited before registration"),
            }
        })?;
        ensure_accounts(&client)?;
        tracing::info!(%address, "translation worker ready");
        runtime.block_on(async {
            tokio::select! {
                signal = tokio::signal::ctrl_c() => signal.map_err(Into::into),
                _ = terminate.recv() => Ok(()),
                _ = &mut stopped_rx => bail!("Dex Worker exited"),
            }
        })
    })();
    worker.stop();
    worker_thread
        .join()
        .map_err(|_| anyhow::anyhow!("Dex Worker thread panicked"))??;
    result
}

fn ensure_accounts(client: &Client) -> Result<()> {
    for name in ACCOUNTS {
        client.start_flow_with_options(
            &VendorAccountFlow::new(None),
            name,
            (),
            StartFlowOptions::new()
                .request_id(format!("create-{name}"))
                .ignore_already_started(true)
                .initial_attribute(&ACCOUNT, Account::default()),
        )?;
    }
    Ok(())
}

fn run_command(client: &Client, command: Command) -> Result<()> {
    match command {
        Command::Worker => unreachable!(),
        Command::Submit {
            customer_id,
            document_name,
            target_language,
            submission_number,
        } => {
            let supplied = submission_number.is_some();
            let number = submission_number.unwrap_or_else(|| format!("S-{}", Uuid::new_v4()));
            validate_number(&number, "S-")?;
            for value in [&customer_id, &document_name, &target_language] {
                anyhow::ensure!(
                    !value.trim().is_empty() && value.len() <= 4096,
                    "document fields must contain between 1 and 4096 bytes and cannot be blank"
                );
            }
            let account = account_for(&customer_id).to_owned();
            let ticket = Ticket {
                submission_number: number.clone(),
                attempt: 1,
            };
            let document = Document {
                customer_id,
                document_name,
                target_language,
            };
            let record = Submission {
                ticket,
                document: document.clone(),
                account,
                phase: Phase::AwaitingAdmission,
            };
            let start = client.start_flow_with_options(
                &SubmissionFlow::new(None),
                &number,
                Offer {
                    attempt: 1,
                    delay_secs: 0,
                },
                StartFlowOptions::new()
                    .request_id(&number)
                    .ignore_already_started(true)
                    .initial_attribute(&SUBMISSION, record),
            );
            start.with_context(|| format!("could not confirm submission {number}"))?;
            if supplied {
                let saved = get_submission(client, &number)?;
                anyhow::ensure!(
                    saved.document == document,
                    "submission number {number} is already assigned to another document"
                );
            }
            print_json(json!({ "submission_number": number }))
        }
        Command::SubmissionStatus { submission_number } => {
            validate_number(&submission_number, "S-")?;
            submission_status(client, &submission_number)
        }
        Command::JobStatus { translation_number } => {
            submission_status(client, &submission_number_for(&translation_number)?)
        }
        Command::Stop { translation_number } => {
            let record = get_submission(client, &submission_number_for(&translation_number)?)?;
            let id = record.ticket.job_flow_id();
            let result = control(|options| {
                client.invoke_rpc_without_input_with_options(&id, STOP_TRANSLATION, options)
            });
            match result {
                Ok(true) => print_json(
                    json!({ "translation_number": translation_number, "status": "stop_requested" }),
                ),
                Ok(false) | Err(SdkError::FlowNotActiveOrNotFound { .. }) => {
                    bail!("translation {translation_number} has no active job to stop")
                }
                Err(error) => Err(error.into()),
            }
        }
        Command::Retry { translation_number } => {
            let number = submission_number_for(&translation_number)?;
            if !control(|options| {
                client.invoke_rpc_without_input_with_options(&number, RETRY_TRANSLATION, options)
            })? {
                bail!(
                    "retry requires a failed or stopped translation whose outcome has been recorded"
                );
            }
            print_json(
                json!({ "translation_number": translation_number, "status": "retry_submitted" }),
            )
        }
        Command::Close { account } => {
            validate_account(&account)?;
            let intake = control(|options| {
                client.invoke_rpc_without_input_with_options(&account, CLOSE_INTAKE, options)
            })?;
            print_json(json!({ "account": account, "intake": intake }))
        }
        Command::Accounts { account } => {
            let names = match account.as_deref() {
                Some(name) => {
                    validate_account(name)?;
                    vec![name]
                }
                None => ACCOUNTS.to_vec(),
            };
            let counts = names
                .into_iter()
                .map(|name| {
                    let (state,) = client.get_attributes(name, (&*ACCOUNT,))?;
                    let state = state
                        .with_context(|| format!("account {name} has not been initialized"))?;
                    Ok(json!({
                        "account": name,
                        "intake": state.intake,
                        "waiting": state.waiting.len(),
                        "running": state.active.len(),
                    }))
                })
                .collect::<Result<Vec<_>>>()?;
            print_json(counts)
        }
    }
}

fn get_submission(client: &Client, number: &str) -> Result<Submission> {
    let (record,) = client.get_attributes(number, (&*SUBMISSION,))?;
    record.with_context(|| format!("missing submission record {number}"))
}

fn submission_status(client: &Client, number: &str) -> Result<()> {
    let record = get_submission(client, number)?;
    let id = record.ticket.job_flow_id();
    let mut status = serde_json::to_value(&record.phase)?;
    if !matches!(record.phase, Phase::Settled { .. }) {
        match client.get_attributes(&id, (&*JOB_OUTCOME, &*STOP_REQUESTED)) {
            Ok((Some(outcome), _)) => status = json!({ "status": "settling", "outcome": outcome }),
            Ok((None, Some(true))) => status = json!({ "status": "stop_requested" }),
            Ok((None, _)) => status = json!({ "status": "running" }),
            Err(SdkError::FlowNotFound { .. }) => {}
            Err(error) => return Err(error.into()),
        }
    }
    print_json(json!({
        "submission_number": number,
        "translation_number": record.ticket.translation_number(),
        "account": record.account,
        "document": record.document,
        "attempt": record.ticket.attempt,
        "state": status,
    }))
}

fn control<T>(mut call: impl FnMut(RpcInvokeOptions) -> SdkResult<T>) -> SdkResult<T> {
    let request = Uuid::new_v4().to_string();
    for attempt in 1..=10 {
        let result = call(RpcInvokeOptions::new().request_id(&request));
        let retryable = match &result {
            Err(SdkError::RpcLockConflict { .. }) => true,
            Err(error) => error.service_error().is_some_and(|service| {
                matches!(
                    service.code(),
                    GrpcCode::Unavailable | GrpcCode::DeadlineExceeded
                )
            }),
            Ok(_) => false,
        };
        if !retryable || attempt == 10 {
            return result;
        }
        thread::sleep(Duration::from_millis(25 * attempt));
    }
    unreachable!()
}

fn validate_account(name: &str) -> Result<()> {
    anyhow::ensure!(
        ACCOUNTS.contains(&name),
        "expected an account from account-1 through account-4"
    );
    Ok(())
}

fn validate_number(number: &str, prefix: &str) -> Result<()> {
    let uuid = number
        .strip_prefix(prefix)
        .context("incorrect number prefix")?;
    anyhow::ensure!(
        Uuid::parse_str(uuid).is_ok_and(|value| value.to_string() == uuid),
        "expected {prefix} followed by a lowercase hyphenated UUID"
    );
    Ok(())
}

fn submission_number_for(translation_number: &str) -> Result<String> {
    validate_number(translation_number, "T-")?;
    Ok(format!("S-{}", &translation_number[2..]))
}

fn print_json(value: impl Serialize) -> Result<()> {
    println!("{}", serde_json::to_string(&value)?);
    Ok(())
}
