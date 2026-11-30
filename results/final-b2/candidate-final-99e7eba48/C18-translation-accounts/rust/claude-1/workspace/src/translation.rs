//! One translation job. Its Flow ID is the translation number.
//!
//! The job submits the document to the vendor, polls until the vendor finishes (this can take
//! hours), and reports to its account so that the account can free the slot.

use std::sync::LazyLock;
use std::thread;
use std::time::Duration;

use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, RetryPolicy,
    RpcInvokeOptions, SdkError, Step, StepDecision, StepList, StepOptions,
};
use serde::{Deserialize, Serialize};

use crate::account::RECORD_TRANSLATION_FINISHED;
use crate::deps::ClientHandle;
use crate::model::{account_flow_id, translation_flow_id, Document};
use crate::vendor::{check_vendor_translation, submit_to_vendor, vendor_result_ref, VendorStatus};

/// Longest a translation may run before the job gives up.
pub const TRANSLATION_TIMEOUT: Duration = Duration::from_secs(24 * 3600);
const VENDOR_POLL_INTERVAL: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TranslationRequest {
    pub document: Document,
    pub account: u8,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum TranslationState {
    Translating,
    Translated,
    Failed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TranslationRecord {
    pub state: TranslationState,
    pub result_ref: Option<String>,
    pub failure: Option<String>,
}

pub static TRANSLATION: LazyLock<Attribute<TranslationRecord>> =
    LazyLock::new(|| Attribute::new("translation"));

pub struct TranslationJobFlow {
    translate_document: TranslateDocument,
    record_translation_failure: RecordTranslationFailure,
    report_translation_finished: ReportTranslationFinished,
}

impl TranslationJobFlow {
    pub fn new(client: ClientHandle) -> Self {
        Self {
            translate_document: TranslateDocument,
            record_translation_failure: RecordTranslationFailure,
            report_translation_finished: ReportTranslationFinished { client },
        }
    }
}

impl Default for TranslationJobFlow {
    fn default() -> Self {
        Self::new(ClientHandle::default())
    }
}

impl Flow for TranslationJobFlow {
    type StartInput = TranslationRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.translate_document)
            .and(&self.record_translation_failure)
            .and(&self.report_translation_finished)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&TRANSLATION)
    }
}

/// Submits the document to the vendor and waits for the vendor to finish it.
#[derive(Default)]
struct TranslateDocument;

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Send the document to the vendor and wait until it is translated."
impl Step for TranslateDocument {
    type Input = TranslationRequest;

    fn options(&self) -> StepOptions<Self::Input> {
        // The wait for the vendor can last hours, so the whole Flow timeout bounds it. The
        // loop heartbeats on every poll, so the heartbeat timeout only covers one poll.
        StepOptions::new()
            .execute_method_timeout(TRANSLATION_TIMEOUT)
            .heartbeat_timeout(Duration::from_secs(120))
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(3)
                    .total_duration(TRANSLATION_TIMEOUT),
            )
            .on_execute_failure_proceed_to(&RecordTranslationFailure)
    }

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        let translation_id = translation_flow_id(&request.document.id);
        TRANSLATION.set(
            context,
            TranslationRecord { state: TranslationState::Translating, result_ref: None, failure: None },
        )?;
        let ticket = submit_to_vendor(request.account, &translation_id, &request.document);
        loop {
            match check_vendor_translation(&ticket, &request.document) {
                VendorStatus::Done => {
                    TRANSLATION.set(
                        context,
                        TranslationRecord {
                            state: TranslationState::Translated,
                            result_ref: Some(vendor_result_ref(&ticket)),
                            failure: None,
                        },
                    )?;
                    return Ok(StepDecision::go_to(&ReportTranslationFinished { client: ClientHandle::EMPTY }, request));
                }
                VendorStatus::Failed => {
                    TRANSLATION.set(
                        context,
                        TranslationRecord {
                            state: TranslationState::Failed,
                            result_ref: None,
                            failure: Some("the vendor rejected the document".to_string()),
                        },
                    )?;
                    return Ok(StepDecision::go_to(&ReportTranslationFinished { client: ClientHandle::EMPTY }, request));
                }
                VendorStatus::Running => {
                    if context.is_cancelled() {
                        return Ok(StepDecision::dead_end());
                    }
                    context.record_heartbeat()?;
                    thread::sleep(VENDOR_POLL_INTERVAL);
                }
            }
        }
    }
}

/// Records that the vendor call kept failing, then still frees the account slot.
#[derive(Default)]
struct RecordTranslationFailure;

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Record that the vendor call failed."
impl Step for RecordTranslationFailure {
    type Input = TranslationRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        let detail = context
            .recovery_error()
            .map(|failure| format!("{}: {}", failure.error_type(), failure.detail()))
            .unwrap_or_else(|| "vendor call failed".to_string());
        TRANSLATION.set(
            context,
            TranslationRecord { state: TranslationState::Failed, result_ref: None, failure: Some(detail) },
        )?;
        Ok(StepDecision::go_to(&ReportTranslationFinished { client: ClientHandle::EMPTY }, request))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TranslationOutcome {
    pub translation_number: String,
    pub state: TranslationState,
}

/// Tells the account that this translation no longer occupies a slot.
struct ReportTranslationFinished {
    client: ClientHandle,
}


// dex:group group-id:report group-label:"Report"
// dex:explanation text:"Tell the account that the translation no longer holds a slot."
impl Step for ReportTranslationFinished {
    type Input = TranslationRequest;

    fn options(&self) -> StepOptions<Self::Input> {
        // If the report never lands, the account notices the closed job by reconciling.
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(60))
            .execute_retry(RetryPolicy::new().maximum_attempts(10))
    }

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        let translation_number = translation_flow_id(&request.document.id);
        let reported = self.client.get()?.invoke_rpc_with_options(
            &account_flow_id(request.account),
            RECORD_TRANSLATION_FINISHED,
            request.document.id.clone(),
            RpcInvokeOptions::new().request_id(format!("finished:{translation_number}")),
        );
        match reported {
            Ok(()) => {}
            // The account is gone; nothing holds a slot for this job any more.
            Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => {}
            Err(error) => return Err(HandlerError::from_error(error)),
        }
        let record = TRANSLATION.get_required(context)?;
        Ok(StepDecision::graceful_complete(TranslationOutcome {
            translation_number,
            state: record.state,
        }))
    }
}
