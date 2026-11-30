mod account;
mod model;
mod translation;

use account::{AccountFlow, CLOSE_INTAKE, INTAKE, ensure_account};
use anyhow::{Context as _, Result, bail, ensure};
use clap::{Parser, Subcommand};
use dex_blob_cache::{BlobCache, BlobCacheConfig};
use dex_sdk::{
    Client, ClientOptions, FlowStatus, PullWorkerOptions, Registry, SdkError, Worker, WorkerOptions,
};
use model::{ACCOUNTS, Document, VENDOR_WINDOW, account_for};
use serde_json::{Value, json};
use std::{env, fs, path::PathBuf, sync::Arc, thread, time::Duration};
use translation::{
    DOCUMENT, JOB_STATE, JobState, STOP_TRANSLATION, TranslationFlow, start_translation,
};
use uuid::Uuid;

#[derive(Parser)]
#[command(about = "Run the Dex translation worker or operate the translation service")]
struct Args {
    #[arg(
        long,
        env = "DEX_SERVER_ADDRESS",
        default_value = "127.0.0.1:8801",
        global = true
    )]
    dex_address: String,
    #[arg(
        long,
        env = "TRANSLATION_CACHE_DIR",
        default_value = ".translation-cache",
        global = true
    )]
    cache_dir: PathBuf,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Register a worker and initialize the four accounts.
    Worker,
    /// Submit a document and return its submission and translation numbers.
    Submit {
        customer_id: String,
        document_name: String,
        target_language: String,
    },
    /// Look up a submission by its S- number.
    Submission { submission_number: String },
    /// Look up the latest run of a translation by its T- number.
    Translation { translation_number: String },
    /// Stop a waiting translation or request a stop after its current vendor call settles.
    StopTranslation { translation_number: String },
    /// Start another run of a failed or stopped translation under the same T- number.
    RetryTranslation { translation_number: String },
    /// Read queue and running counts for all four accounts.
    Accounts,
    /// Read queue and running counts for one account.
    Account { account: String },
    /// Freeze an account queue and drain the existing translation leases.
    CloseAccount { account: String },
}

fn main() -> Result<()> {
    let args = Args::parse();
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into()),
        )
        .init();

    fs::create_dir_all(&args.cache_dir)?;
    let cache_dir = tempfile::Builder::new()
        .prefix("translation-")
        .tempdir_in(&args.cache_dir)?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir.path().to_owned(),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let client = Arc::new(Client::try_new(
        Registry::new()
            .register(AccountFlow::default())?
            .register(TranslationFlow::default())?,
        cache.clone(),
        ClientOptions::new().server_address(&args.dex_address),
    )?);

    let result = match args.command {
        Command::Worker => run_worker(&args.dex_address, client.clone(), cache.clone()),
        command => run_command(&client, command).and_then(|output| {
            println!("{}", serde_json::to_string_pretty(&output)?);
            Ok(())
        }),
    };
    drop(client);
    let closed = cache.close();
    result?;
    closed?;
    Ok(())
}

fn run_worker(address: &str, client: Arc<Client>, cache: Arc<BlobCache>) -> Result<()> {
    let base =
        env::var("DEX_TEST_SERVICES_URL").context("set DEX_TEST_SERVICES_URL for the worker")?;
    let endpoint = reqwest::Url::parse(&format!(
        "{}/vendor/translations",
        base.trim_end_matches('/')
    ))?;
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .timeout(VENDOR_WINDOW + Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let vendor_runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let registry = Registry::new()
        .register(AccountFlow::new(client.clone()))?
        .register(TranslationFlow::new(
            client.clone(),
            endpoint,
            http,
            vendor_runtime,
        ))?;
    let worker = Arc::new(Worker::try_new(
        registry,
        cache,
        WorkerOptions::new().server_address(address).pull(
            PullWorkerOptions::new()
                .max_concurrent_tasks(192)
                .reserved_rpc_tasks(24),
        ),
    )?);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let pull_worker = worker.clone();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let worker_thread = thread::spawn(move || {
        let result = pull_worker.start();
        let _ = done_tx.send(());
        result
    });

    let result = (|| -> Result<()> {
        runtime.block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
        })??;
        for account in ACCOUNTS {
            ensure_account(&client, account)?;
        }
        eprintln!("Translation worker ready on Dex {address}");
        runtime.block_on(async {
            tokio::select! {
                signal = tokio::signal::ctrl_c() => signal?,
                _ = done_rx => {}
            }
            Ok(())
        })
    })();

    worker.stop();
    let worker_result = worker_thread
        .join()
        .map_err(|_| anyhow::anyhow!("Dex worker panicked"))?;
    result?;
    worker_result?;
    Ok(())
}

fn run_command(client: &Client, command: Command) -> Result<Value> {
    match command {
        Command::Worker => unreachable!("worker has its own entry point"),
        Command::Submit {
            customer_id,
            document_name,
            target_language,
        } => {
            ensure!(!customer_id.trim().is_empty(), "customer ID is required");
            ensure!(
                !document_name.trim().is_empty(),
                "document name is required"
            );
            ensure!(
                !target_language.trim().is_empty(),
                "target language is required"
            );
            let id = Uuid::new_v4();
            let submission_number = format!("S-{id}");
            let translation_number = format!("T-{id}");
            let account = account_for(&customer_id);
            let document = Document {
                submission_number: submission_number.clone(),
                customer_id,
                document_name,
                target_language,
                account: account.to_owned(),
            };
            let run_id = start_translation(
                client,
                &translation_number,
                document,
                format!("submit-{translation_number}"),
            )?;
            Ok(
                json!({ "submission_number": submission_number, "translation_number": translation_number,
                "account": account, "run_id": run_id }),
            )
        }
        Command::Submission { submission_number } => {
            let translation = translation_number(&submission_number, 'S')?;
            read_translation(client, &translation)
        }
        Command::Translation {
            translation_number: number,
        } => read_translation(client, &translation_number(&number, 'T')?),
        Command::StopTranslation {
            translation_number: number,
        } => {
            let number = translation_number(&number, 'T')?;
            let info = client.describe_flow(&number)?;
            if info.status != FlowStatus::Running {
                return read_translation(client, &number);
            }
            match client.invoke_rpc(&number, STOP_TRANSLATION, info.run_id.clone()) {
                Ok(state) => {
                    Ok(json!({ "translation_number": number, "run_id": info.run_id, "job": state }))
                }
                Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. }) => {
                    read_translation(client, &number)
                }
                Err(error) => Err(error.into()),
            }
        }
        Command::RetryTranslation {
            translation_number: number,
        } => {
            let number = translation_number(&number, 'T')?;
            let info = client.describe_flow(&number)?;
            let (document, state) = client.get_attributes(&number, (&*DOCUMENT, &*JOB_STATE))?;
            ensure!(
                info.status != FlowStatus::Running,
                "translation is still active"
            );
            ensure!(
                info.status == FlowStatus::Failed
                    || matches!(state, Some(JobState::Stopped { .. })),
                "only failed or stopped translations can be retried",
            );
            ensure!(
                client.describe_flow(&number)?.run_id == info.run_id,
                "translation run changed during retry"
            );
            let document = document.context("translation is missing its submitted document")?;
            let run_id =
                start_translation(client, &number, document, format!("retry-{}", info.run_id))?;
            Ok(json!({ "translation_number": number, "run_id": run_id }))
        }
        Command::Accounts => {
            let statuses = ACCOUNTS
                .iter()
                .map(|account| read_account(client, account))
                .collect::<Result<Vec<_>>>()?;
            Ok(json!(statuses))
        }
        Command::Account { account } => read_account(client, &account),
        Command::CloseAccount { account } => {
            validate_account(&account)?;
            ensure_account(client, &account)?;
            Ok(json!(
                client.invoke_rpc_without_input(&account, CLOSE_INTAKE)?
            ))
        }
    }
}

fn translation_number(number: &str, prefix: char) -> Result<String> {
    let uuid = number
        .strip_prefix(&format!("{prefix}-"))
        .and_then(|id| Uuid::parse_str(id).ok())
        .with_context(|| format!("expected a {prefix}- translation service number"))?;
    Ok(format!("T-{uuid}"))
}

fn read_translation(client: &Client, number: &str) -> Result<Value> {
    // A replacement run can start between SDK requests. Read again if that happened.
    for _ in 0..3 {
        let before = client.describe_flow(number)?;
        let (document, state) = client.get_attributes(number, (&*DOCUMENT, &*JOB_STATE))?;
        let after = client.describe_flow(number)?;
        if before.run_id == after.run_id && before.status == after.status {
            return Ok(
                json!({ "translation_number": number, "run_id": after.run_id,
                "dex_status": format!("{:?}", after.status),
                "document": document, "job": state }),
            );
        }
    }
    bail!("translation run was changing while it was being read")
}

fn validate_account(account: &str) -> Result<()> {
    ensure!(
        ACCOUNTS.contains(&account),
        "unknown vendor account {account}"
    );
    Ok(())
}

fn read_account(client: &Client, account: &str) -> Result<Value> {
    validate_account(account)?;
    let (intake,) = match client.get_attributes(account, (&*INTAKE,)) {
        Ok(value) => value,
        Err(SdkError::FlowNotFound { .. }) => (None,),
        Err(error) => return Err(error.into()),
    };
    Ok(json!(intake.unwrap_or_default().status(account)))
}
