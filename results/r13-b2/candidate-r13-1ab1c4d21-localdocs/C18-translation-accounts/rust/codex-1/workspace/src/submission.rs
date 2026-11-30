use std::sync::{Arc, LazyLock};

use dex_sdk::{
    Attribute, Client, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, SdkResult,
    StartFlowOptions, Step, StepDecision, StepList, StepOptions,
};
use serde::{Deserialize, Serialize};

use crate::{account, translation};

pub static RECEIPT: LazyLock<Attribute<Receipt>> =
    LazyLock::new(|| Attribute::new("submission-receipt"));

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Document {
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Receipt {
    pub submission_number: String,
    pub translation_number: String,
    pub account: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Work {
    pub document: Document,
    pub receipt: Receipt,
}

#[derive(Default)]
pub struct SubmissionFlow {
    handoff: RegisterTranslation,
}

impl SubmissionFlow {
    pub fn new(client: Arc<Client>) -> Self {
        Self {
            handoff: RegisterTranslation {
                client: Some(client),
            },
        }
    }
}

impl Flow for SubmissionFlow {
    type StartInput = Work;

    fn steps(&self) -> StepList<'_, Work> {
        StepList::start(&self.handoff)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&RECEIPT)
    }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Hands the accepted document to the translation job under its stable number."
#[derive(Default)]
struct RegisterTranslation {
    client: Option<Arc<Client>>,
}

impl Step for RegisterTranslation {
    type Input = Work;

    fn options(&self) -> StepOptions<Work> {
        StepOptions::new().on_execute_failure_proceed_to(&RegisterTranslation::default())
    }

    fn execute(&self, _: &mut Context, work: Work) -> HandlerResult<StepDecision> {
        let client = self.client.as_deref().expect("worker Client");
        translation::start(client, &work).map_err(HandlerError::from_error)?;
        Ok(StepDecision::graceful_complete(work.receipt))
    }
}

pub fn submit(client: &Client, document: Document, id: &str) -> SdkResult<Receipt> {
    let receipt = Receipt {
        submission_number: format!("S-{id}"),
        translation_number: format!("T-{id}"),
        account: account::for_customer(&document.customer_id).to_owned(),
    };
    let options = StartFlowOptions::new()
        .request_id(format!("submit-{}", receipt.submission_number))
        .ignore_already_started(true)
        .initial_attribute(&RECEIPT, receipt.clone());
    client.start_flow_with_options(
        &SubmissionFlow::default(),
        &receipt.submission_number,
        Work {
            document,
            receipt: receipt.clone(),
        },
        options,
    )?;
    Ok(receipt)
}
