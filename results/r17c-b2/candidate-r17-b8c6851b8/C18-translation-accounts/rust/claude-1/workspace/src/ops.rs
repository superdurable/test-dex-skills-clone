//! User actions and reads, as plain functions over the Client.
use crate::account::*;
use crate::model::*;
use crate::translation::*;
use dex_sdk::*;
use serde_json::{json, Value};

#[derive(Debug)]
pub enum OpError {
    NotFound,
    Conflict(String),
    Invalid(String),
    Dex(SdkError),
}

impl From<SdkError> for OpError {
    fn from(error: SdkError) -> Self {
        match error {
            SdkError::FlowNotFound { .. } | SdkError::FlowNotActiveOrNotFound { .. } => OpError::NotFound,
            SdkError::FlowAlreadyStarted { .. } => OpError::Conflict("already started".into()),
            other => OpError::Dex(other),
        }
    }
}

fn status_name(status: FlowStatus) -> &'static str {
    match status {
        FlowStatus::Running => "running",
        FlowStatus::Completed => "completed",
        FlowStatus::Failed => "failed",
        FlowStatus::Canceled => "canceled",
        FlowStatus::Terminated => "terminated",
        _ => "closed",
    }
}

fn template_flow() -> TranslationFlow {
    TranslationFlow::new(None, String::new())
}

/// Accepts a document and returns its submission number (also its translation number) at once.
/// The translation job owns the document from here: it keeps offering it to its account
/// until the account accepts it.
pub fn submit(client: &Client, customer_id: &str, document_name: &str, target_language: &str) -> Result<String, OpError> {
    if customer_id.is_empty() || document_name.is_empty() || target_language.is_empty() {
        return Err(OpError::Invalid("customer_id, document_name and target_language are required".into()));
    }
    let number = format!("S-{}", uuid::Uuid::new_v4().simple());
    let document = Document {
        number: number.clone(),
        customer_id: customer_id.to_string(),
        document_name: document_name.to_string(),
        target_language: target_language.to_string(),
        account: account_for_customer(customer_id),
    };
    start_translation(client, &document, StartFlowOptions::new().request_id(number.clone()))?;
    Ok(number)
}

fn start_translation(client: &Client, document: &Document, options: StartFlowOptions) -> Result<(), OpError> {
    let options = options
        .initial_attribute(&STATE, STATE_AWAITING.to_string())
        .initial_attribute(&EPOCH, 0)
        .initial_attribute(&DOCUMENT, document.clone());
    let input = OfferInput { document: document.clone(), attempt: 0, delay_secs: 0 };
    client.start_flow_with_options(&template_flow(), &document.number, input, options)?;
    Ok(())
}

pub fn translation(client: &Client, number: &str) -> Result<Value, OpError> {
    let info = client.describe_flow(number)?;
    let (state, vendor_job, document) = client.get_attributes(number, (&STATE, &VENDOR_JOB, &DOCUMENT))?;
    Ok(json!({
        "translation_number": number,
        "status": status_name(info.status),
        "state": state,
        "vendor_job_id": vendor_job,
        "account": document.map(|d| d.account),
    }))
}

/// Starts the translation again under the same number, through its account's admission.
pub fn retry(client: &Client, number: &str) -> Result<(), OpError> {
    let info = client.describe_flow(number)?;
    if info.status == FlowStatus::Running {
        return Err(OpError::Conflict("translation is still running".into()));
    }
    let (document,) = client.get_attributes(number, (&DOCUMENT,))?;
    let document = document.ok_or(OpError::NotFound)?;
    start_translation(client, &document, StartFlowOptions::new().id_reuse_policy(IdReusePolicy::AllowIfPreviousFailed))
}

pub fn stop(client: &Client, number: &str) -> Result<(), OpError> {
    match client.stop_flow(number, StopFlowOptions::cancel().reason("stopped by operator")) {
        Ok(()) | Err(SdkError::FlowClosing { .. }) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub fn close_account(client: &Client, account: &str) -> Result<Value, OpError> {
    check_account(account)?;
    let mut result = client.invoke_rpc_without_input(&account_flow_id(account), CLOSE_INTAKE);
    for _ in 0..50 {
        if !matches!(result, Err(SdkError::RpcLockConflict { .. })) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
        result = client.invoke_rpc_without_input(&account_flow_id(account), CLOSE_INTAKE);
    }
    match result {
        Ok(started) => Ok(json!({"account": account, "closing": true, "already_closing": !started})),
        Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowNotFound { .. }) | Err(SdkError::FlowClosing { .. }) => {
            Ok(json!({"account": account, "closing": false, "note": "intake already closed"}))
        }
        Err(error) => Err(error.into()),
    }
}

fn check_account(account: &str) -> Result<(), OpError> {
    if account_names().iter().any(|a| a == account) {
        Ok(())
    } else {
        Err(OpError::NotFound)
    }
}

pub fn account(client: &Client, account: &str) -> Result<Value, OpError> {
    check_account(account)?;
    let flow_id = account_flow_id(account);
    let idle = json!({"account": account, "intake": "closed", "waiting": 0, "translating": 0});
    let info = match client.describe_flow(&flow_id) {
        Ok(info) => info,
        Err(SdkError::FlowNotFound { .. }) | Err(SdkError::FlowNotActiveOrNotFound { .. }) => return Ok(idle),
        Err(error) => return Err(error.into()),
    };
    if info.status != FlowStatus::Running {
        return Ok(idle);
    }
    let load = match client.invoke_rpc_without_input(&flow_id, GET_ACCOUNT_LOAD) {
        Ok(load) => load,
        // The account shut down between the two calls.
        Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowNotFound { .. }) => return Ok(idle),
        Err(error) => return Err(error.into()),
    };
    Ok(json!({
        "account": account,
        "intake": if load.closing { "closing" } else { "open" },
        "waiting": load.waiting,
        "translating": load.translating,
    }))
}

pub fn accounts(client: &Client) -> Result<Value, OpError> {
    let mut all = Vec::new();
    for name in account_names() {
        all.push(account(client, &name)?);
    }
    Ok(Value::Array(all))
}
