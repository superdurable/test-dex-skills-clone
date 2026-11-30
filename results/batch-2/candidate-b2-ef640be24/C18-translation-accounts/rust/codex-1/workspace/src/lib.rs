//! A translation job. Account admission is not implemented yet; see README.md.
use dex_sdk::{
    Attribute, Client, Context, Flow, HandlerResult, PersistenceSchema, Registry, SdkResult,
    StartFlowOptions, Step, StepDecision, StepList, StopFlowOptions,
};
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

pub static TRANSLATION_STATUS: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("translation-status"));
pub static TRANSLATED_DOCUMENT: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("translated-document"));

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TranslationRequest {
    pub customer_id: String,
    pub document: String,
    pub account: u8,
}

#[derive(Default)]
pub struct TranslationJob {
    translate: Translate,
}

impl Flow for TranslationJob {
    type StartInput = TranslationRequest;
    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.translate)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&TRANSLATION_STATUS)
            .attribute(&TRANSLATED_DOCUMENT)
    }
}

#[derive(Default)]
struct Translate;

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Translate the document using the selected vendor account."
impl Step for Translate {
    type Input = TranslationRequest;
    fn execute(
        &self,
        context: &mut Context,
        request: TranslationRequest,
    ) -> HandlerResult<StepDecision> {
        let translated = vendor_translate(&request.account, &request.document, context.flow_id());
        TRANSLATED_DOCUMENT.set(context, translated)?;
        TRANSLATION_STATUS.set(context, "completed".to_owned())?;
        Ok(StepDecision::graceful_complete(()))
    }
}

// Fixed result; a real implementation must honor the idempotency key.
fn vendor_translate(_account: &u8, _document: &str, _idempotency_key: &str) -> String {
    "translated document".to_owned()
}

pub fn registry() -> SdkResult<Registry> {
    Registry::new().register(TranslationJob::default())
}

/// Minimal client boundary for the implemented translation job.
pub struct Controller<'a> {
    pub client: &'a Client,
}
impl Controller<'_> {
    pub fn start(&self, number: &str, request: TranslationRequest) -> SdkResult<String> {
        self.client.start_flow_with_options(
            &TranslationJob::default(),
            number,
            request,
            StartFlowOptions::new()
                .request_id(number)
                .ignore_already_started(true),
        )
    }
    pub fn stop(&self, number: &str) -> SdkResult<()> {
        self.client.stop_flow(number, StopFlowOptions::cancel())
    }
    pub fn read(&self, number: &str) -> SdkResult<(Option<String>, Option<String>)> {
        self.client
            .get_attributes(number, (&TRANSLATION_STATUS, &TRANSLATED_DOCUMENT))
    }
}
