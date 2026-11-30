//! The translation job: one document, one Flow, identified by its translation number.

use std::sync::LazyLock;
use std::sync::mpsc;
use std::time::Duration;

use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, RetryPolicy,
    Rpc, RpcList, Step, StepDecision, StepList, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};

use crate::model::{DocumentInfo, deps};

pub static JOB_DOCUMENT: LazyLock<Attribute<DocumentInfo>> =
    LazyLock::new(|| Attribute::new("job-document"));
pub static JOB_STATE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("job-state"));
pub static JOB_VENDOR_ID: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("job-vendor-job-id"));
pub static JOB_FAILURE: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("job-failure"));
/// An account slot grants this job the right to run; the message is the delivery that won it.
static SLOT_GRANTED: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("slot-granted"));

pub const BEGIN_TRANSLATION: Rpc<String, ()> = Rpc::new("BeginTranslation");

/// Start input of a translation job.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct JobStart {
    pub document: DocumentInfo,
    /// The offer whose account slot may start this run.
    pub delivery_id: String,
}

#[derive(Default)]
pub struct TranslationJobFlow {
    await_account_slot: AwaitAccountSlot,
    translate_document: TranslateDocument,
    record_translation_failure: RecordTranslationFailure,
}

impl Flow for TranslationJobFlow {
    type StartInput = JobStart;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.await_account_slot)
            .and(&self.translate_document)
            .and(&self.record_translation_failure)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&JOB_DOCUMENT)
            .attribute(&JOB_STATE)
            .attribute(&JOB_VENDOR_ID)
            .attribute(&JOB_FAILURE)
            .channel(&SLOT_GRANTED)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().procedure(BEGIN_TRANSLATION, Self::begin_translation)
    }
}

impl TranslationJobFlow {
    fn begin_translation(&self, context: &mut Context, delivery_id: String) -> HandlerResult<()> {
        SLOT_GRANTED.publish(context, delivery_id)
    }
}

// dex:group group-id:queue group-label:"Queue"
// dex:explanation text:"Waits until the vendor account grants a translation slot."
#[derive(Default)]
struct AwaitAccountSlot;

impl Step for AwaitAccountSlot {
    type Input = JobStart;

    fn wait_for(&self, context: &mut Context, _input: JobStart) -> HandlerResult<Wait> {
        if JOB_STATE.get(context)?.is_none() {
            JOB_STATE.set(context, "queued".to_string())?;
        }
        Ok(Wait::until(SLOT_GRANTED.for_one()))
    }

    fn execute(&self, context: &mut Context, input: JobStart) -> HandlerResult<StepDecision> {
        let granted = SLOT_GRANTED.condition_results(context)?;
        // A grant from an older offer of the same document is ignored.
        if granted.contains(&input.delivery_id) {
            JOB_STATE.set(context, "translating".to_string())?;
            return Ok(StepDecision::go_to(&TranslateDocument, input.document));
        }
        Ok(StepDecision::go_to(self, input))
    }
}

enum VendorOutcome {
    Done(String),
    Permanent(String),
    Transient(String),
}

#[derive(Deserialize)]
struct VendorResponse {
    vendor_job_id: String,
}

fn call_vendor(document: &DocumentInfo) -> VendorOutcome {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(6 * 3600 + 1800)))
        .build()
        .into();
    let url = format!("{}/vendor/translations", deps().vendor_url);
    let body = serde_json::json!({
        // The translation number is stable across retries, crashes and overlapping attempts.
        "idempotency_key": document.translation_number,
        "account": document.account,
        "submission_number": document.submission_number,
        "customer_id": document.customer_id,
        "document_name": document.document_name,
        "target_language": document.target_language,
    });
    match agent.post(&url).send_json(&body) {
        Ok(mut response) => match response.body_mut().read_json::<VendorResponse>() {
            Ok(parsed) => VendorOutcome::Done(parsed.vendor_job_id),
            Err(error) => VendorOutcome::Transient(format!("unreadable vendor reply: {error}")),
        },
        Err(ureq::Error::StatusCode(code)) if (400..500).contains(&code) && code != 408 && code != 429 => {
            VendorOutcome::Permanent(format!("vendor rejected the document with status {code}"))
        }
        Err(error) => VendorOutcome::Transient(error.to_string()),
    }
}

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Calls the vendor service, which answers within 6 hours."
#[derive(Default)]
struct TranslateDocument;

impl Step for TranslateDocument {
    type Input = DocumentInfo;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(7 * 3600))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(5))
                    .maximum_interval(Duration::from_secs(300))
                    .maximum_attempts(6)
                    .total_duration(Duration::from_secs(48 * 3600)),
            )
            .on_execute_failure_proceed_to(&RecordTranslationFailure)
    }

    fn execute(&self, context: &mut Context, document: DocumentInfo) -> HandlerResult<StepDecision> {
        // The blocking vendor call runs on its own thread so this handler can heartbeat and
        // observe cancellation while the vendor works for hours.
        let (sender, receiver) = mpsc::channel();
        let document_for_call = document.clone();
        std::thread::spawn(move || {
            let _ = sender.send(call_vendor(&document_for_call));
        });
        let outcome = loop {
            match receiver.recv_timeout(Duration::from_secs(15)) {
                Ok(outcome) => break outcome,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if context.is_cancelled() {
                        return Ok(StepDecision::dead_end());
                    }
                    context.record_heartbeat()?;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(HandlerError::new("VendorCallLost", "vendor call thread ended"));
                }
            }
        };
        match outcome {
            VendorOutcome::Done(vendor_job_id) => {
                JOB_VENDOR_ID.set(context, vendor_job_id.clone())?;
                JOB_STATE.set(context, "translated".to_string())?;
                Ok(StepDecision::graceful_complete(vendor_job_id))
            }
            VendorOutcome::Permanent(reason) => {
                JOB_STATE.set(context, "failed".to_string())?;
                JOB_FAILURE.set(context, reason.clone())?;
                Ok(StepDecision::force_fail(reason))
            }
            VendorOutcome::Transient(reason) => Err(HandlerError::new("VendorUnavailable", reason)),
        }
    }
}

// dex:group group-id:failure group-label:"Failure"
// dex:explanation text:"Records that the vendor could not translate the document."
#[derive(Default)]
struct RecordTranslationFailure;

impl Step for RecordTranslationFailure {
    type Input = DocumentInfo;

    fn execute(&self, context: &mut Context, document: DocumentInfo) -> HandlerResult<StepDecision> {
        let detail = context
            .recovery_error()
            .map(|failure| format!("{}: {}", failure.error_type(), failure.detail()))
            .unwrap_or_else(|| "unknown failure".to_string());
        JOB_STATE.set(context, "failed".to_string())?;
        JOB_FAILURE.set(context, detail)?;
        Ok(StepDecision::force_fail(format!(
            "translation {} failed",
            document.translation_number
        )))
    }
}
