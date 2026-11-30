//! Controller: runs the Worker and a small JSON HTTP API.
//!
//! POST /submissions                 {customer_id, document_name, target_language}
//! GET  /submissions/{S}             where the document is
//! GET  /translations/{T}            status of one translation job
//! POST /translations/{T}/retry      offer a failed/canceled translation again
//! POST /translations/{T}/stop       stop a translation
//! GET  /accounts                    waiting / translating per account
//! GET  /accounts/{A}                one account
//! POST /accounts/{A}/close          close the account's current intake
//!
//! Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL (vendor),
//! CONTROLLER_ADDRESS (default 127.0.0.1:8080), CACHE_DIRECTORY.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, FlowStatus, IdReusePolicy, PullWorkerOptions,
    SdkError, StartFlowOptions, StopFlowOptions, Worker, WorkerOptions,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tiny_http::{Header, Method, Request, Response, Server};
use translation_service::account::{CLOSE_INTAKE, GET_ACCOUNT_STATUS};
use translation_service::model::{
    AccountStatus, Document, account_flow_id, account_for_customer, all_accounts,
    status_name, submission_flow_id, translation_number,
};
use translation_service::translation::{DOCUMENT, RESULT, STATUS};
use translation_service::{SubmissionFlow, create_client_registry, create_worker_registry};

static SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Deserialize)]
struct NewSubmission {
    customer_id: String,
    document_name: String,
    target_language: String,
}

type Reply = (u16, Value);

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let server_address =
        std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string());
    let vendor_url = std::env::var("DEX_TEST_SERVICES_URL")
        .map_err(|_| "DEX_TEST_SERVICES_URL must point at the vendor service")?;
    let listen = std::env::var("CONTROLLER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8080".to_string());
    let cache_dir = PathBuf::from(
        std::env::var("CACHE_DIRECTORY").unwrap_or_else(|_| "./.dex-cache".to_string()),
    );
    std::fs::create_dir_all(&cache_dir)?;

    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir,
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let client = Arc::new(Client::try_new(
        create_client_registry()?,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&server_address),
    )?);
    let worker = Arc::new(Worker::try_new(
        create_worker_registry(Arc::clone(&client), vendor_url)?,
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&server_address)
            // Up to 100 translations run at once, plus watchers, offers, and RPCs.
            .pull(PullWorkerOptions::new().max_concurrent_tasks(256)),
    )?);
    let running = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || running.start());
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    runtime
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
        })
        .map_err(|_| "worker registration timed out")??;

    let http = Server::http(&listen).map_err(|e| format!("cannot listen on {listen}: {e}"))?;
    println!("controller listening on http://{listen}");
    for request in http.incoming_requests() {
        let client = Arc::clone(&client);
        thread::spawn(move || handle(&client, request));
    }
    worker.stop();
    worker_thread.join().map_err(|_| "worker thread panicked")??;
    cache.close()?;
    Ok(())
}

fn handle(client: &Client, mut request: Request) {
    let mut body = String::new();
    // A body that cannot be read is treated as empty.
    drop(request.as_reader().read_to_string(&mut body));
    let path = request.url().split('?').next().unwrap_or("").to_string();
    let parts: Vec<&str> = path.trim_matches('/').split('/').collect();
    let (code, value) = route(client, request.method(), &parts, &body);
    let response = Response::from_string(value.to_string())
        .with_status_code(code)
        .with_header(
            Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                .expect("static header is valid"),
        );
    drop(request.respond(response));
}

fn route(client: &Client, method: &Method, parts: &[&str], body: &str) -> Reply {
    match (method, parts) {
        (Method::Post, ["submissions"]) => submit(client, body),
        (Method::Get, ["submissions", s]) => lookup_translation(client, &translation_number(s), Some(s)),
        (Method::Get, ["translations", t]) => lookup_translation(client, t, None),
        (Method::Post, ["translations", t, "retry"]) => retry(client, t),
        (Method::Post, ["translations", t, "stop"]) => stop(client, t),
        (Method::Get, ["accounts"]) => {
            let all: Vec<Value> = all_accounts()
                .iter()
                .map(|a| json!(account_status(client, a)))
                .collect();
            (200, json!(all))
        }
        (Method::Get, ["accounts", a]) => (200, json!(account_status(client, a))),
        (Method::Post, ["accounts", a, "close"]) => close(client, a),
        _ => (404, json!({"error": "not found"})),
    }
}

fn error_reply(error: &SdkError) -> Reply {
    (500, json!({"error": error.to_string()}))
}

fn new_submission_number() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = SEQUENCE.fetch_add(1, Ordering::SeqCst);
    format!("S-{millis}-{:x}-{seq}", std::process::id())
}

fn submit(client: &Client, body: &str) -> Reply {
    let Ok(new) = serde_json::from_str::<NewSubmission>(body) else {
        return (400, json!({"error": "customer_id, document_name, target_language required"}));
    };
    if new.customer_id.is_empty() || new.document_name.is_empty() || new.target_language.is_empty() {
        return (400, json!({"error": "fields must not be empty"}));
    }
    let document = Document {
        submission_number: new_submission_number(),
        account: account_for_customer(&new.customer_id),
        customer_id: new.customer_id,
        document_name: new.document_name,
        target_language: new.target_language,
        attempt: 0,
        offer: 0,
    };
    let flow_id = submission_flow_id(&document);
    let result = client.start_flow_with_options(
        &SubmissionFlow::default(),
        &flow_id,
        document.clone(),
        StartFlowOptions::new().request_id(flow_id.clone()),
    );
    match result {
        Ok(_) => (
            202,
            json!({
                "submission_number": document.submission_number,
                "translation_number": translation_number(&document.submission_number),
                "account": document.account,
            }),
        ),
        Err(error) => error_reply(&error),
    }
}

fn lookup_translation(client: &Client, number: &str, submission: Option<&str>) -> Reply {
    match client.describe_flow(number) {
        Ok(info) => {
            let (document, status, result) =
                client.get_attributes(number, (&*DOCUMENT, &*STATUS, &*RESULT)).unwrap_or((None, None, None));
            (
                200,
                json!({
                    "translation_number": number,
                    "state": status_name(info.status),
                    "translation_status": status,
                    "document": document,
                    "vendor_result": result,
                }),
            )
        }
        Err(SdkError::FlowNotFound { .. }) => match submission {
            Some(s) => (
                200,
                json!({"submission_number": s, "state": "waiting for its account", "translation_number": number}),
            ),
            None => (404, json!({"error": "no translation started under this number"})),
        },
        Err(error) => error_reply(&error),
    }
}

fn retry(client: &Client, number: &str) -> Reply {
    let info = match client.describe_flow(number) {
        Ok(info) => info,
        Err(SdkError::FlowNotFound { .. }) => {
            return (404, json!({"error": "no translation started under this number"}));
        }
        Err(error) => return error_reply(&error),
    };
    if matches!(info.status, FlowStatus::Running | FlowStatus::Completed) {
        return (409, json!({"error": format!("translation is {}", status_name(info.status))}));
    }
    let Ok((Some(mut document),)) = client.get_attributes(number, (&*DOCUMENT,)) else {
        return (500, json!({"error": "document of the translation is unreadable"}));
    };
    // The retry goes back through the account, so its limits still hold.
    document.attempt += 1;
    document.offer = 0;
    let flow_id = submission_flow_id(&document);
    match client.start_flow_with_options(
        &SubmissionFlow::default(),
        &flow_id,
        document,
        StartFlowOptions::new()
            .request_id(flow_id.clone())
            .id_reuse_policy(IdReusePolicy::Disallow)
            .ignore_already_started(true),
    ) {
        Ok(_) => (202, json!({"translation_number": number, "retry": "offered to its account"})),
        Err(error) => error_reply(&error),
    }
}

fn stop(client: &Client, number: &str) -> Reply {
    match client.stop_flow(number, StopFlowOptions::cancel().reason("stopped by operator")) {
        Ok(()) => (200, json!({"translation_number": number, "stopped": true})),
        Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => (
            404,
            json!({"error": "no running translation under this number"}),
        ),
        Err(SdkError::FlowClosing { .. }) => (200, json!({"translation_number": number, "stopped": true})),
        Err(error) => error_reply(&error),
    }
}

fn account_status(client: &Client, account: &str) -> AccountStatus {
    let id = account_flow_id(account);
    let shut = AccountStatus {
        account: account.to_string(),
        state: "shut down".to_string(),
        waiting: 0,
        translating: 0,
    };
    match client.describe_flow(&id) {
        Ok(info) if info.status == FlowStatus::Running => {
            match client.invoke_rpc_without_input(&id, GET_ACCOUNT_STATUS) {
                Ok(mut status) => {
                    status.account = account.to_string();
                    status
                }
                Err(_) => AccountStatus { state: "unknown".to_string(), ..shut },
            }
        }
        _ => shut,
    }
}

fn close(client: &Client, account: &str) -> Reply {
    if !all_accounts().iter().any(|a| a == account) {
        return (404, json!({"error": "unknown account"}));
    }
    let id = account_flow_id(account);
    // The RPC takes the intake lock and fails at once on a conflict: retry briefly.
    for _ in 0..10 {
        match client.invoke_rpc(&id, CLOSE_INTAKE, ()) {
            Ok(()) => return (200, json!({"account": account, "intake": "closed"})),
            Err(SdkError::RpcLockConflict { .. }) => thread::sleep(Duration::from_millis(300)),
            Err(SdkError::FlowNotFound { .. } | SdkError::FlowNotActiveOrNotFound { .. }) => {
                return (200, json!({"account": account, "intake": "already shut down"}));
            }
            Err(error) => return error_reply(&error),
        }
    }
    (503, json!({"error": "account busy, try again"}))
}
