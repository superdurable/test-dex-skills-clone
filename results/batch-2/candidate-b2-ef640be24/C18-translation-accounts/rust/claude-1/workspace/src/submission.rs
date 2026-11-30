//! One submitted document. Flow ID = `submission-<submission number>`.
//!
//! The Flow owns the document until an account has started its translation job. It offers the
//! document to the customer's account, and offers it again after a refusal or after the account
//! gave it back, so a submitted document is never lost.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Channel, Client, Context, Flow, HandlerResult, IdReusePolicy, PersistenceSchema,
    Rpc, RpcList, SdkError, StartFlowOptions, Step, StepDecision, StepList, StepOptions, Timer,
    Wait,
};
use serde::{Deserialize, Serialize};

use crate::account::{AccountFlow, OFFER_DOCUMENT};
use crate::deps::Deps;
use crate::model::{
    account_flow_id, account_for_customer, translation_flow_id, DocumentOffer, OfferReply,
    SubmissionEvent, SubmissionEventKind, SubmissionRequest, SubmissionStatus,
};

pub static SUBMISSION_STATUS: LazyLock<Attribute<SubmissionStatus>> =
    LazyLock::new(|| Attribute::new("submission-status"));
pub static SUBMISSION_EVENTS: LazyLock<Channel<SubmissionEvent>> =
    LazyLock::new(|| Channel::new("submission-events"));

/// Called by the account. Only publishes; the waiting Step decides.
pub const NOTIFY_SUBMISSION: Rpc<SubmissionEvent, ()> = Rpc::new("NotifySubmission");

/// How long a refused or returned document waits before the next offer.
const OFFER_AGAIN_AFTER: Duration = Duration::from_secs(30);

/// Carries one offer round through the Steps.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OfferRound {
    pub request: SubmissionRequest,
    pub account_id: String,
    pub epoch: u32,
}

pub struct SubmissionFlow {
    route: RouteSubmission,
    offer: OfferToAccount,
    await_start: AwaitStart,
    wait_to_offer_again: WaitToOfferAgain,
}

impl SubmissionFlow {
    pub fn new(deps: Deps) -> Self {
        Self {
            route: RouteSubmission { deps: deps.clone() },
            offer: OfferToAccount { deps: deps.clone() },
            await_start: AwaitStart { deps: deps.clone() },
            wait_to_offer_again: WaitToOfferAgain { deps },
        }
    }

    fn publish_submission_event(
        &self,
        context: &mut Context,
        event: SubmissionEvent,
    ) -> HandlerResult<()> {
        SUBMISSION_EVENTS.publish(context, event)
    }
}

impl Flow for SubmissionFlow {
    type StartInput = SubmissionRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.route)
            .and(&self.offer)
            .and(&self.await_start)
            .and(&self.wait_to_offer_again)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&SUBMISSION_STATUS)
            .channel(&SUBMISSION_EVENTS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().procedure(NOTIFY_SUBMISSION, Self::publish_submission_event)
    }
}

fn status(state: &str, round: &OfferRound, translation_no: &str) -> SubmissionStatus {
    SubmissionStatus {
        state: state.to_string(),
        account_id: round.account_id.clone(),
        epoch: round.epoch,
        translation_no: translation_no.to_string(),
    }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Picks the customer's vendor account; all documents of a customer share it."
struct RouteSubmission {
    deps: Deps,
}

impl Step for RouteSubmission {
    type Input = SubmissionRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        let account_id = account_for_customer(&request.customer_id);
        let round = OfferRound { request, account_id, epoch: 1 };
        SUBMISSION_STATUS.set(context, status("received", &round, ""))?;
        Ok(StepDecision::go_to(&OfferToAccount { deps: self.deps.clone() }, round))
    }
}

/// Many documents may be offered at once; the account serializes them with an RPC lock, so a
/// lock conflict is retried a few times at once before the offer is deferred.
fn invoke_offer(
    client: &Client,
    account_flow: &str,
    offer: &DocumentOffer,
) -> Result<OfferReply, SdkError> {
    let mut attempt = 0u64;
    loop {
        match client.invoke_rpc(account_flow, OFFER_DOCUMENT, offer.clone()) {
            Err(SdkError::RpcLockConflict { .. }) if attempt < 30 => {
                attempt += 1;
                // Spread competing offers apart: the delay depends on the submission and attempt.
                let spread = offer.submission_no.bytes().fold(attempt, |acc, b| {
                    acc.wrapping_mul(31).wrapping_add(u64::from(b))
                });
                std::thread::sleep(Duration::from_millis(50 + spread % 250));
            }
            other => return other,
        }
    }
}

/// Offers the document. Opens the account when it is shut down. Every failure becomes a
/// later new offer, never an error that could fail the Flow.
fn offer_once(deps: &Deps, client: &Client, round: &OfferRound) -> Option<OfferReply> {
    let account_flow = account_flow_id(&round.account_id);
    let offer = DocumentOffer {
        submission_no: round.request.submission_no.clone(),
        epoch: round.epoch,
        customer_id: round.request.customer_id.clone(),
        document: round.request.document.clone(),
    };
    match invoke_offer(client, &account_flow, &offer) {
        Ok(reply) => Some(reply),
        Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => {
            // A document sent to a shut-down account opens it again.
            let open = client.start_flow_with_options(
                &AccountFlow::new(deps.clone()),
                &account_flow,
                round.account_id.clone(),
                StartFlowOptions::new()
                    .id_reuse_policy(IdReusePolicy::AllowIfNotRunning)
                    .request_id(format!(
                        "open-{}-{}-{}",
                        round.account_id, round.request.submission_no, round.epoch
                    ))
                    .ignore_already_started(true),
            );
            match open {
                Ok(_) => invoke_offer(client, &account_flow, &offer).ok(),
                Err(_) => None,
            }
        }
        Err(error) => {
            tracing::warn!(account = %round.account_id, error = %error, "offer to account failed; will offer again");
            None
        }
    }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Offers the document to its account; the account may accept or refuse."
struct OfferToAccount {
    deps: Deps,
}

impl Step for OfferToAccount {
    type Input = OfferRound;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_method_timeout(Duration::from_secs(60))
    }

    fn execute(&self, context: &mut Context, round: Self::Input) -> HandlerResult<StepDecision> {
        let reply = offer_once(&self.deps, self.deps.client()?, &round);
        match reply {
            Some(OfferReply::Accepted) => {
                SUBMISSION_STATUS.set(context, status("waiting-at-account", &round, ""))?;
                Ok(StepDecision::go_to(&AwaitStart { deps: self.deps.clone() }, round))
            }
            _ => {
                SUBMISSION_STATUS.set(context, status("refused-will-retry", &round, ""))?;
                Ok(StepDecision::go_to(&WaitToOfferAgain { deps: self.deps.clone() }, round))
            }
        }
    }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Waits until the account starts the translation or gives the document back."
struct AwaitStart {
    deps: Deps,
}

impl Step for AwaitStart {
    type Input = OfferRound;

    fn wait_for(&self, _context: &mut Context, _round: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(SUBMISSION_EVENTS.for_one()))
    }

    fn execute(&self, context: &mut Context, round: Self::Input) -> HandlerResult<StepDecision> {
        let events = SUBMISSION_EVENTS.condition_results(context)?;
        let Some(event) = events.into_iter().next() else {
            return Ok(StepDecision::go_to(&AwaitStart { deps: self.deps.clone() }, round));
        };
        if event.epoch != round.epoch {
            // Late duplicate of an earlier offer round.
            return Ok(StepDecision::go_to(&AwaitStart { deps: self.deps.clone() }, round));
        }
        if event.kind == SubmissionEventKind::Started {
            let translation_no = round.request.submission_no.clone();
            SUBMISSION_STATUS.set(context, status("translation-started", &round, &translation_no))?;
            return Ok(StepDecision::graceful_complete(translation_flow_id(&translation_no)));
        }
        SUBMISSION_STATUS.set(context, status("returned-will-retry", &round, ""))?;
        Ok(StepDecision::go_to(&WaitToOfferAgain { deps: self.deps.clone() }, round))
    }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Waits a while, then offers the document to the account again."
struct WaitToOfferAgain {
    deps: Deps,
}

impl Step for WaitToOfferAgain {
    type Input = OfferRound;

    fn wait_for(&self, _context: &mut Context, _round: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(OFFER_AGAIN_AFTER)))
    }

    fn execute(&self, _context: &mut Context, round: Self::Input) -> HandlerResult<StepDecision> {
        let next = OfferRound { epoch: round.epoch + 1, ..round };
        Ok(StepDecision::go_to(&OfferToAccount { deps: self.deps.clone() }, next))
    }
}
