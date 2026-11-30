//! One translation job. Flow ID = `translation-<translation number>`.

use std::sync::LazyLock;
use std::thread;
use std::time::Duration;

use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, RetryPolicy, SdkError,
    Step, StepDecision, StepList, StepOptions,
};
use serde::{Deserialize, Serialize};

use crate::account::REPORT_TRANSLATION_FINISHED;
use crate::deps::Deps;
use crate::model::account_flow_id;
use crate::vendor::VendorJobState;

pub static TRANSLATION_STATUS: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("translation-status"));
pub static TRANSLATED_TEXT: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("translated-text"));

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Document {
    pub name: String,
    pub source_language: String,
    pub target_language: String,
    pub text: String,
}

/// Input of one translation job.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TranslationRequest {
    pub translation_no: String,
    pub account_id: String,
    pub customer_id: String,
    pub document: Document,
}

const POLL_INTERVAL: Duration = Duration::from_secs(20);
const MAX_VENDOR_WAIT: Duration = Duration::from_secs(12 * 3600);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TranslationResult {
    pub request: TranslationRequest,
    pub text: String,
}

pub struct TranslationJobFlow {
    accept: AcceptTranslation,
    translate: Translate,
    report_finished: ReportFinished,
    record_failure: RecordFailure,
}

impl TranslationJobFlow {
    pub fn new(deps: Deps) -> Self {
        Self {
            accept: AcceptTranslation { deps: deps.clone() },
            translate: Translate { deps: deps.clone() },
            report_finished: ReportFinished { deps: deps.clone() },
            record_failure: RecordFailure { deps },
        }
    }
}

impl Flow for TranslationJobFlow {
    type StartInput = TranslationRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.accept)
            .and(&self.translate)
            .and(&self.report_finished)
            .and(&self.record_failure)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&TRANSLATION_STATUS)
            .attribute(&TRANSLATED_TEXT)
    }
}

/// Tells the account its slot is free. A closed or missing account run needs no telling.
fn tell_account_finished(deps: &Deps, request: &TranslationRequest) -> HandlerResult<()> {
    match deps.client()?.invoke_rpc(
        &account_flow_id(&request.account_id),
        REPORT_TRANSLATION_FINISHED,
        request.translation_no.clone(),
    ) {
        Ok(()) => Ok(()),
        Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => Ok(()),
        Err(error) => Err(HandlerError::from_error(error)),
    }
}

// dex:group group-id:vendor group-label:"Vendor"
// dex:explanation text:"Marks the translation as running."
struct AcceptTranslation {
    deps: Deps,
}

impl Step for AcceptTranslation {
    type Input = TranslationRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        TRANSLATION_STATUS.set(context, "translating".to_string())?;
        Ok(StepDecision::go_to(&Translate { deps: self.deps.clone() }, request))
    }
}

// dex:group group-id:vendor group-label:"Vendor"
// dex:explanation text:"Hands the document to the vendor account and waits for the result."
struct Translate {
    deps: Deps,
}

impl Step for Translate {
    type Input = TranslationRequest;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(MAX_VENDOR_WAIT)
            .heartbeat_timeout(Duration::from_secs(60))
            .execute_retry(RetryPolicy::new().maximum_attempts(3).total_duration(MAX_VENDOR_WAIT))
            .on_execute_failure_proceed_to(&RecordFailure { deps: self.deps.clone() })
    }

    fn execute(
        &self,
        context: &mut Context,
        request: Self::Input,
    ) -> HandlerResult<StepDecision> {
        // The flow ID is the idempotency key: a retried attempt reuses the vendor job.
        let vendor_job = self
            .deps
            .vendor
            .submit_translation(&request.account_id, context.flow_id(), &request.document)
            .map_err(HandlerError::from_error)?;
        loop {
            match self
                .deps
                .vendor
                .translation_state(&vendor_job)
                .map_err(HandlerError::from_error)?
            {
                VendorJobState::Done(text) => {
                    return Ok(StepDecision::go_to(
                        &ReportFinished { deps: self.deps.clone() },
                        TranslationResult { request, text },
                    ));
                }
                VendorJobState::Failed(reason) => {
                    return Err(HandlerError::new("VendorTranslationFailed", reason));
                }
                VendorJobState::Running => {}
            }
            if context.is_cancelled() {
                return Ok(StepDecision::dead_end());
            }
            context.record_heartbeat()?;
            thread::sleep(POLL_INTERVAL);
        }
    }
}

// dex:group group-id:vendor group-label:"Vendor"
// dex:explanation text:"Stores the translated text and frees the account slot."
struct ReportFinished {
    deps: Deps,
}

impl Step for ReportFinished {
    type Input = TranslationResult;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(30))
            .execute_retry(RetryPolicy::new().maximum_attempts(5))
    }

    fn execute(&self, context: &mut Context, result: Self::Input) -> HandlerResult<StepDecision> {
        TRANSLATED_TEXT.set(context, result.text.clone())?;
        TRANSLATION_STATUS.set(context, "done".to_string())?;
        // If this keeps failing, the account's own sweep frees the slot.
        tell_account_finished(&self.deps, &result.request)?;
        Ok(StepDecision::graceful_complete(result.text))
    }
}

// dex:group group-id:vendor group-label:"Vendor"
// dex:explanation text:"Records that the vendor translation failed and frees the account slot."
struct RecordFailure {
    deps: Deps,
}

impl Step for RecordFailure {
    type Input = TranslationRequest;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(30))
            .execute_retry(RetryPolicy::new().maximum_attempts(5))
    }

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        TRANSLATION_STATUS.set(context, "failed".to_string())?;
        tell_account_finished(&self.deps, &request)?;
        Ok(StepDecision::force_fail("vendor translation failed"))
    }
}
