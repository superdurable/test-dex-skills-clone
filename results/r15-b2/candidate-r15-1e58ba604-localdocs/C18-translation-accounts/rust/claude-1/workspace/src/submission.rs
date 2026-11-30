//! Submission: durable intake of one document. Starts the translation job, then offers the
//! document to its account until the account accepts it.

use std::time::Duration;

use dex_sdk::{
    Context, Flow, HandlerError, HandlerResult, IdReusePolicy, RetryPolicy, SdkError,
    StartFlowOptions, Step, StepDecision, StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::account::{OFFER_DOCUMENT, open_account};
use crate::job::{JOB_DOCUMENT, JobStart, TranslationJobFlow};
use crate::model::{Delivery, OfferReply, account_flow_id, deps};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SubmitInput {
    pub delivery: Delivery,
    /// Start the translation job first (false for documents handed back by a closed account).
    pub ensure_job: bool,
    pub round: u32,
    pub delay_secs: u32,
}

#[derive(Default)]
pub struct SubmissionFlow {
    offer_to_account: OfferToAccount,
    offer_recovery: OfferRecovery,
}

impl Flow for SubmissionFlow {
    type StartInput = SubmitInput;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.offer_to_account).and(&self.offer_recovery)
    }
}

impl SubmitInput {
    fn again(&self, delay_secs: u32, job_started: bool) -> SubmitInput {
        SubmitInput {
            delivery: self.delivery.clone(),
            ensure_job: self.ensure_job && !job_started,
            round: self.round + 1,
            delay_secs,
        }
    }
}

// dex:group group-id:offer group-label:"Offer"
// dex:explanation text:"Starts the job and offers the document to its account until accepted."
#[derive(Default)]
struct OfferToAccount;

impl Step for OfferToAccount {
    type Input = SubmitInput;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(120))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(2))
                    .maximum_interval(Duration::from_secs(30))
                    .maximum_attempts(8),
            )
            .on_execute_failure_proceed_to(&OfferRecovery)
    }

    fn wait_for(&self, _context: &mut Context, input: SubmitInput) -> HandlerResult<Wait> {
        if input.delay_secs == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::until(Timer::by_duration(Duration::from_secs(u64::from(input.delay_secs)))))
    }

    fn execute(&self, _context: &mut Context, input: SubmitInput) -> HandlerResult<StepDecision> {
        let client = &deps().client;
        let document = &input.delivery.document;
        if input.ensure_job {
            let options = StartFlowOptions::new()
                .request_id(input.delivery.delivery_id.clone())
                .ignore_already_started(true)
                .id_reuse_policy(IdReusePolicy::AllowIfPreviousFailed)
                .initial_attribute(&JOB_DOCUMENT, document.clone());
            let start = JobStart {
                document: document.clone(),
                delivery_id: input.delivery.delivery_id.clone(),
            };
            match client.start_flow_with_options(
                &TranslationJobFlow::default(),
                &document.translation_number,
                start,
                options,
            ) {
                Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => {}
                Err(error) => return Err(HandlerError::from_error(error)),
            }
        }
        let account_flow = account_flow_id(&document.account);
        match client.invoke_rpc(&account_flow, OFFER_DOCUMENT, input.delivery.clone()) {
            Ok(OfferReply::Accepted) => {
                Ok(StepDecision::graceful_complete(document.account.clone()))
            }
            Ok(OfferReply::Full | OfferReply::Closed) => {
                let delay = 5 + input.round.min(55);
                Ok(StepDecision::go_to(self, input.again(delay, true)))
            }
            Err(SdkError::RpcLockConflict { .. }) => {
                Ok(StepDecision::go_to(self, input.again(1, true)))
            }
            Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => {
                // Shut down or never opened: a document sent to the account opens it again.
                open_account(&document.account).map_err(HandlerError::from_error)?;
                Ok(StepDecision::go_to(self, input.again(1, true)))
            }
            Err(error) => Err(HandlerError::from_error(error)),
        }
    }
}

// dex:group group-id:offer group-label:"Offer"
// dex:explanation text:"After repeated failures, waits and offers again so no document is lost."
#[derive(Default)]
struct OfferRecovery;

impl Step for OfferRecovery {
    type Input = SubmitInput;

    fn execute(&self, _context: &mut Context, input: SubmitInput) -> HandlerResult<StepDecision> {
        // The job start is idempotent, so it may be repeated.
        let next = SubmitInput {
            delivery: input.delivery.clone(),
            ensure_job: input.ensure_job,
            round: input.round + 1,
            delay_secs: 30,
        };
        Ok(StepDecision::go_to(&OfferToAccount, next))
    }
}
