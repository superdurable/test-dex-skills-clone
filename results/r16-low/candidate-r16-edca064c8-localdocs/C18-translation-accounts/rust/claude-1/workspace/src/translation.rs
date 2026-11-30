//! One document translation: a top-level Flow whose Flow ID is the translation number.

use std::sync::LazyLock;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepOptions,
};
use serde::{Deserialize, Serialize};

use crate::model::{Document, VendorResult};

pub static DOCUMENT: LazyLock<Attribute<Document>> = LazyLock::new(|| Attribute::new("document"));
pub static STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("status"));
pub static RESULT: LazyLock<Attribute<VendorResult>> = LazyLock::new(|| Attribute::new("result"));

/// One vendor call answers within 6 hours.
const VENDOR_CALL_LIMIT: Duration = Duration::from_secs(6 * 3600 + 15 * 60);

#[derive(Default)]
pub struct TranslationFlow {
    translate: Translate,
    record_failure: RecordTranslationFailure,
}

impl TranslationFlow {
    pub fn new(vendor_url: String) -> Self {
        Self {
            translate: Translate { vendor_url },
            record_failure: RecordTranslationFailure,
        }
    }
}

impl Flow for TranslationFlow {
    type StartInput = Document;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.translate).and(&self.record_failure)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&DOCUMENT)
            .attribute(&STATUS)
            .attribute(&RESULT)
    }
}

#[derive(Serialize)]
struct VendorRequest<'a> {
    idempotency_key: &'a str,
    account: &'a str,
    submission_number: &'a str,
    customer_id: &'a str,
    document_name: &'a str,
    target_language: &'a str,
}

#[derive(Deserialize)]
struct VendorResponse {
    vendor_job_id: String,
    status: String,
}

enum VendorOutcome {
    Done(VendorResponse),
    Permanent(String),
    Transient(String),
}

fn call_vendor(url: &str, key: &str, doc: &Document) -> VendorOutcome {
    let agent = ureq::AgentBuilder::new().timeout(VENDOR_CALL_LIMIT).build();
    let body = VendorRequest {
        idempotency_key: key,
        account: &doc.account,
        submission_number: &doc.submission_number,
        customer_id: &doc.customer_id,
        document_name: &doc.document_name,
        target_language: &doc.target_language,
    };
    match agent
        .post(&format!("{url}/vendor/translations"))
        .send_json(serde_json::json!(body))
    {
        Ok(response) => match response.into_json::<VendorResponse>() {
            Ok(parsed) => VendorOutcome::Done(parsed),
            Err(error) => VendorOutcome::Transient(format!("bad vendor response: {error}")),
        },
        Err(ureq::Error::Status(code, response)) => {
            let text = response.into_string().unwrap_or_default();
            if (400..500).contains(&code) && code != 408 && code != 429 {
                VendorOutcome::Permanent(format!("vendor refused ({code}): {text}"))
            } else {
                VendorOutcome::Transient(format!("vendor error ({code}): {text}"))
            }
        }
        Err(error) => VendorOutcome::Transient(format!("vendor unreachable: {error}")),
    }
}

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Calls the vendor account with the translation number as reference and records the result."
#[derive(Default)]
struct Translate {
    vendor_url: String,
}

impl Step for Translate {
    type Input = Document;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(VENDOR_CALL_LIMIT + Duration::from_secs(900))
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(5)
                    .total_duration(Duration::from_secs(48 * 3600)),
            )
            .on_execute_failure_proceed_to(&RecordTranslationFailure)
    }

    fn execute(&self, context: &mut Context, doc: Self::Input) -> HandlerResult<StepDecision> {
        // The vendor deduplicates on this reference, so retries and overlapping
        // attempts are one translation.
        let key = context.flow_id().to_string();
        let (sender, receiver) = mpsc::channel();
        let url = self.vendor_url.clone();
        let call_doc = doc.clone();
        thread::spawn(move || {
            // A closed receiver means the attempt was canceled; nothing to report.
            drop(sender.send(call_vendor(&url, &key, &call_doc)));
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
            VendorOutcome::Done(response) => {
                RESULT.set(
                    context,
                    VendorResult {
                        vendor_job_id: response.vendor_job_id.clone(),
                        status: response.status,
                    },
                )?;
                STATUS.set(context, "translated".to_string())?;
                Ok(StepDecision::graceful_complete(response.vendor_job_id))
            }
            VendorOutcome::Permanent(reason) => {
                STATUS.set(context, "failed".to_string())?;
                Ok(StepDecision::force_fail(reason))
            }
            VendorOutcome::Transient(reason) => Err(HandlerError::new("VendorUnavailable", reason)),
        }
    }
}

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Marks the translation failed after the vendor call ran out of retries."
#[derive(Default)]
struct RecordTranslationFailure;

impl Step for RecordTranslationFailure {
    type Input = Document;

    fn execute(&self, context: &mut Context, _doc: Self::Input) -> HandlerResult<StepDecision> {
        STATUS.set(context, "failed".to_string())?;
        Ok(StepDecision::force_fail("vendor translation failed"))
    }
}
