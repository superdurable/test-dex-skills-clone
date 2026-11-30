//! A customer's submission. Its Flow ID is `submission-<number>`, and the number is what the
//! customer gets at once. The Flow keeps offering the document to its account until the account
//! accepts it, so an accepted submission is never lost, even across restarts.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, IdReusePolicy, PersistenceSchema,
    RetryPolicy, RpcInvokeOptions, SdkError, StartFlowOptions, Step, StepDecision, StepList,
    StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::account::{AccountFlow, AccountStart, OfferOutcome, OFFER_DOCUMENT};
use crate::deps::ClientHandle;
use crate::model::{account_flow_id, account_for_customer, Document};

/// Pause before the same document is offered to a refusing account again.
const REOFFER_DELAY: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SubmissionRequest {
    pub document: Document,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OfferAttempt {
    pub document: Document,
    pub account: u8,
    pub attempt: u32,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum SubmissionState {
    /// Not yet taken by the account; offered again until it is.
    Offering,
    Accepted,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SubmissionStatus {
    pub state: SubmissionState,
    pub account: u8,
    pub attempts: u32,
    pub last_refusal: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SubmissionReceipt {
    pub submission_number: String,
    pub account: u8,
}

pub static SUBMISSION_STATUS: LazyLock<Attribute<SubmissionStatus>> =
    LazyLock::new(|| Attribute::new("submission-status"));

pub struct SubmissionFlow {
    assign_account: AssignAccount,
    offer_document: OfferDocument,
    wait_to_reoffer: WaitToReoffer,
}

impl SubmissionFlow {
    pub fn new(client: ClientHandle) -> Self {
        Self {
            assign_account: AssignAccount,
            offer_document: OfferDocument { client },
            wait_to_reoffer: WaitToReoffer,
        }
    }
}

impl Default for SubmissionFlow {
    fn default() -> Self {
        Self::new(ClientHandle::default())
    }
}

impl Flow for SubmissionFlow {
    type StartInput = SubmissionRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.assign_account)
            .and(&self.offer_document)
            .and(&self.wait_to_reoffer)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&SUBMISSION_STATUS)
    }
}

/// Chooses the customer's account. One customer always maps to the same account.
#[derive(Default)]
struct AssignAccount;

// dex:group group-id:offer-document group-label:"Offer to account"
// dex:explanation text:"Choose the customer account."
impl Step for AssignAccount {
    type Input = SubmissionRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        let account = account_for_customer(&request.document.customer_id);
        SUBMISSION_STATUS.set(
            context,
            SubmissionStatus { state: SubmissionState::Offering, account, attempts: 0, last_refusal: None },
        )?;
        Ok(StepDecision::go_to(
            &OfferDocument { client: ClientHandle::EMPTY },
            OfferAttempt { document: request.document, account, attempt: 0 },
        ))
    }
}

/// Offers the document to the account, opening the account if it is not running.
struct OfferDocument {
    client: ClientHandle,
}


// dex:group group-id:offer-document group-label:"Offer to account"
// dex:explanation text:"Offer the document to its account and open the account if it is closed."
impl Step for OfferDocument {
    type Input = OfferAttempt;

    fn options(&self) -> StepOptions<Self::Input> {
        // When the account cannot be reached at all, wait and offer again instead of failing.
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(60))
            .execute_retry(RetryPolicy::new().maximum_attempts(5))
            .on_execute_failure_proceed_to(&WaitToReoffer)
    }

    fn execute(&self, context: &mut Context, offer: Self::Input) -> HandlerResult<StepDecision> {
        let client = self.client.get()?;
        let account_id = account_flow_id(offer.account);

        // Start first: a running account rejects this start, a closed one begins a new run.
        let start_options = StartFlowOptions::new().id_reuse_policy(IdReusePolicy::AllowIfNotRunning);
        match client.start_flow_with_options(
            &AccountFlow::default(),
            &account_id,
            AccountStart { account: offer.account },
            start_options,
        ) {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => {}
            Err(error) => return Err(HandlerError::from_error(error)),
        }

        // One request ID per attempt: a repeated call returns the recorded answer, while a
        // later attempt must reach the account again.
        let options = RpcInvokeOptions::new()
            .request_id(format!("offer:{}:{}", offer.document.id, offer.attempt));
        let refusal = match client.invoke_rpc_with_options(
            &account_id,
            OFFER_DOCUMENT,
            offer.document.clone(),
            options,
        ) {
            Ok(OfferOutcome::Accepted) => {
                SUBMISSION_STATUS.set(
                    context,
                    SubmissionStatus {
                        state: SubmissionState::Accepted,
                        account: offer.account,
                        attempts: offer.attempt + 1,
                        last_refusal: None,
                    },
                )?;
                return Ok(StepDecision::graceful_complete(SubmissionReceipt {
                    submission_number: offer.document.id,
                    account: offer.account,
                }));
            }
            Ok(OfferOutcome::Refused { reason }) => reason,
            // The account ended between the start and the offer.
            Err(
                SdkError::FlowNotActiveOrNotFound { .. }
                | SdkError::FlowNotFound { .. }
                | SdkError::FlowClosing { .. },
            ) => "account is shutting down".to_string(),
            Err(error) => return Err(HandlerError::from_error(error)),
        };
        SUBMISSION_STATUS.set(
            context,
            SubmissionStatus {
                state: SubmissionState::Offering,
                account: offer.account,
                attempts: offer.attempt + 1,
                last_refusal: Some(refusal),
            },
        )?;
        Ok(StepDecision::go_to(&WaitToReoffer, offer))
    }
}

/// Waits a durable pause, then offers the document again.
#[derive(Default)]
struct WaitToReoffer;

// dex:group group-id:offer-document group-label:"Offer to account"
// dex:explanation text:"Pause before offering the refused document again."
impl Step for WaitToReoffer {
    type Input = OfferAttempt;

    fn wait_for(&self, _context: &mut Context, _offer: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(REOFFER_DELAY)))
    }

    fn execute(&self, _context: &mut Context, offer: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(
            &OfferDocument { client: ClientHandle::EMPTY },
            OfferAttempt { attempt: offer.attempt + 1, ..offer },
        ))
    }
}
