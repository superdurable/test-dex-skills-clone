//! A submitted document is offered to its account until the account accepts it.

use std::sync::Arc;

use dex_sdk::{
    Client, Context, Flow, HandlerResult, IdReusePolicy, RetryPolicy, SdkError,
    StartFlowOptions, Step, StepDecision, StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::account::{AccountFlow, SUBMIT_DOCUMENT};
use crate::model::{
    Document, NEVER_GIVE_UP, REOFFER_INTERVAL, account_flow_id, handler_error, require_client,
    submission_flow_id,
};
use dex_sdk::RpcInvokeOptions;

#[derive(Default)]
pub struct SubmissionFlow {
    begin: BeginSubmission,
    offer: OfferDocument,
}

impl SubmissionFlow {
    pub fn new(client: Arc<Client>) -> Self {
        Self {
            begin: BeginSubmission,
            offer: OfferDocument {
                client: Some(client),
            },
        }
    }
}

impl Flow for SubmissionFlow {
    type StartInput = Document;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.begin).and(&self.offer)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Offering {
    pub document: Document,
    pub round: u32,
}

// dex:group group-id:offer group-label:"Offer to account"
// dex:explanation text:"Takes over the submitted document and starts offering it."
#[derive(Default)]
struct BeginSubmission;

impl Step for BeginSubmission {
    type Input = Document;

    fn execute(&self, _context: &mut Context, document: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(
            &OfferDocument::default(),
            Offering { document, round: 0 },
        ))
    }
}

// dex:group group-id:offer group-label:"Offer to account"
// dex:explanation text:"Offers the document to its account, opening the account when needed, and tries again later when refused."
#[derive(Default)]
struct OfferDocument {
    client: Option<Arc<Client>>,
}

impl Step for OfferDocument {
    type Input = Offering;

    fn options(&self) -> StepOptions<Self::Input> {
        // A document is never given up on.
        StepOptions::new().execute_retry(RetryPolicy::new().total_duration(NEVER_GIVE_UP))
    }

    fn wait_for(&self, _context: &mut Context, offering: Self::Input) -> HandlerResult<Wait> {
        if offering.round == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::until(Timer::by_duration(REOFFER_INTERVAL)))
    }

    fn execute(&self, _context: &mut Context, offering: Self::Input) -> HandlerResult<StepDecision> {
        let client = require_client(self.client.as_ref())?;
        let account_id = account_flow_id(&offering.document.account);
        // Same ID for retries of this round, so an unknown outcome never admits twice.
        let request_id = format!(
            "offer:{}:{}",
            submission_flow_id(&offering.document),
            offering.round
        );
        let offer = || {
            client.invoke_rpc_with_options(
                &account_id,
                SUBMIT_DOCUMENT,
                offering.document.clone(),
                RpcInvokeOptions::new().request_id(request_id.clone()),
            )
        };
        let mut result = offer();
        if matches!(
            result,
            Err(SdkError::FlowNotFound { .. } | SdkError::FlowNotActiveOrNotFound { .. })
        ) {
            // No open intake run: opening one is what a document sent after a shut down does.
            let started = client.start_flow_with_options(
                &AccountFlow::default(),
                &account_id,
                offering.document.account.clone(),
                StartFlowOptions::new()
                    .id_reuse_policy(IdReusePolicy::AllowIfNotRunning)
                    .request_id(format!("open:{request_id}"))
                    .ignore_already_started(true),
            );
            match started {
                Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => {}
                Err(error) => return Err(handler_error(error)),
            }
            result = offer();
        }
        let accepted = match result {
            Ok(accepted) => accepted,
            // Busy or not open yet: offer again later.
            Err(
                SdkError::RpcLockConflict { .. }
                | SdkError::FlowNotFound { .. }
                | SdkError::FlowNotActiveOrNotFound { .. }
                | SdkError::FlowClosing { .. },
            ) => false,
            Err(error) => return Err(handler_error(error)),
        };
        if accepted {
            return Ok(StepDecision::graceful_complete(account_id));
        }
        Ok(StepDecision::go_to(
            &OfferDocument::default(),
            Offering {
                document: offering.document,
                round: offering.round + 1,
            },
        ))
    }
}
