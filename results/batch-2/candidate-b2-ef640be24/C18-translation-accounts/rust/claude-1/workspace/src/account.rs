//! One vendor account. Flow ID = `account-<account id>`.
//!
//! The run is the account's open intake. It owns the waiting list (bounded) and the set of
//! running translations (bounded), starts translation jobs as slots free up, and shuts down
//! after intake was closed and the running translations finished. A document offered to a shut
//! down account starts a new run (see `submission.rs`).

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Channel, Client, Context, Flow, FlowStatus, HandlerError, HandlerResult,
    PersistenceSchema, Rpc, RpcList, RpcResult, SdkError, StartFlowOptions, Step, StepDecision,
    StepList, StepOptions, Timer, Wait,
};

use crate::deps::Deps;
use crate::model::{
    submission_flow_id, translation_flow_id, AccountState, DocumentOffer, OfferReply,
    SubmissionEvent, SubmissionEventKind, TranslationRequest, MAX_RUNNING_PER_ACCOUNT,
    MAX_WAITING_PER_ACCOUNT,
};
use crate::submission::NOTIFY_SUBMISSION;
use crate::translation::TranslationJobFlow;

/// Waiting and running documents of this run. Operators read it with a Client Attribute read.
pub static ACCOUNT_STATE: LazyLock<Attribute<AccountState>> =
    LazyLock::new(|| Attribute::new("account-state"));
/// The waiting list: documents in arrival order.
pub static WAITING_DOCUMENTS: LazyLock<Channel<DocumentOffer>> =
    LazyLock::new(|| Channel::new("waiting-documents"));
/// Translation numbers whose jobs ended.
pub static FINISHED_TRANSLATIONS: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("finished-translations"));
pub static CLOSE_REQUESTS: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("close-requests"));

pub const OFFER_DOCUMENT: Rpc<DocumentOffer, OfferReply> = Rpc::new("OfferDocument");
pub const CLOSE_ACCOUNT_INTAKE: Rpc<(), ()> = Rpc::new("CloseAccountIntake");
pub const REPORT_TRANSLATION_FINISHED: Rpc<String, ()> = Rpc::new("ReportTranslationFinished");

/// Jobs stopped by an operator never report back. While translations run, the account checks
/// them at this interval, and on every wake-up while it is at capacity.
const CHECK_RUNNING_EVERY: Duration = Duration::from_secs(300);

pub struct AccountFlow {
    open: OpenAccount,
    dispatch: DispatchDocuments,
    close_intake: HandBackWaitingDocuments,
}

impl AccountFlow {
    pub fn new(deps: Deps) -> Self {
        Self {
            open: OpenAccount { deps: deps.clone() },
            dispatch: DispatchDocuments { deps: deps.clone() },
            close_intake: HandBackWaitingDocuments { deps },
        }
    }

    /// Accepts a document unless intake is closed or the waiting list is full. Repeating the
    /// same offer is answered the same way.
    fn offer_document(
        &self,
        context: &mut Context,
        offer: DocumentOffer,
    ) -> HandlerResult<RpcResult<OfferReply>> {
        let mut state = ACCOUNT_STATE.get(context)?.unwrap_or_default();
        let number = &offer.submission_no;
        if state.waiting.contains(number) || state.running.contains(number) {
            return Ok(RpcResult::new(OfferReply::Accepted));
        }
        if state.closing {
            return Ok(RpcResult::new(OfferReply::Refused("intake closed".to_string())));
        }
        if state.waiting.len() >= MAX_WAITING_PER_ACCOUNT {
            return Ok(RpcResult::new(OfferReply::Refused("waiting list full".to_string())));
        }
        state.waiting.push(number.clone());
        ACCOUNT_STATE.set(context, state)?;
        WAITING_DOCUMENTS.publish(context, offer)?;
        Ok(RpcResult::new(OfferReply::Accepted))
    }

    fn close_account_intake(&self, context: &mut Context) -> HandlerResult<()> {
        let mut state = ACCOUNT_STATE.get(context)?.unwrap_or_default();
        if state.closing {
            return Ok(());
        }
        state.closing = true;
        ACCOUNT_STATE.set(context, state)?;
        CLOSE_REQUESTS.publish(context, "close".to_string())
    }

    fn report_translation_finished(
        &self,
        context: &mut Context,
        translation_no: String,
    ) -> HandlerResult<()> {
        FINISHED_TRANSLATIONS.publish(context, translation_no)
    }
}

impl Flow for AccountFlow {
    type StartInput = String;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open)
            .and(&self.dispatch)
            .and(&self.close_intake)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ACCOUNT_STATE)
            .channel(&WAITING_DOCUMENTS)
            .channel(&FINISHED_TRANSLATIONS)
            .channel(&CLOSE_REQUESTS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(OFFER_DOCUMENT.lock(ACCOUNT_STATE.lock()), Self::offer_document)
            .procedure_without_input(
                CLOSE_ACCOUNT_INTAKE.lock(ACCOUNT_STATE.lock()),
                Self::close_account_intake,
            )
            .procedure(REPORT_TRANSLATION_FINISHED, Self::report_translation_finished)
    }
}

/// Tells a submission what happened to its document. A submission that already ended needs
/// no telling.
fn tell_submission(
    client: &Client,
    submission_no: &str,
    epoch: u32,
    kind: SubmissionEventKind,
) -> HandlerResult<()> {
    match client.invoke_rpc(
        &submission_flow_id(submission_no),
        NOTIFY_SUBMISSION,
        SubmissionEvent { epoch, kind },
    ) {
        Ok(()) => Ok(()),
        Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => Ok(()),
        Err(error) => Err(HandlerError::from_error(error)),
    }
}

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Opens the account's intake; documents may be offered from now on."
struct OpenAccount {
    deps: Deps,
}

impl Step for OpenAccount {
    type Input = String;

    fn execute(&self, _context: &mut Context, account_id: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(
            &DispatchDocuments { deps: self.deps.clone() },
            account_id,
        ))
    }
}

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Starts waiting documents while fewer than 25 run, frees finished slots, and shuts the account down after intake closed."
struct DispatchDocuments {
    deps: Deps,
}

impl Step for DispatchDocuments {
    type Input = String;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(120))
            .execute_lock(ACCOUNT_STATE.lock())
    }

    fn wait_for(&self, context: &mut Context, _account_id: Self::Input) -> HandlerResult<Wait> {
        let state = ACCOUNT_STATE.get(context)?.unwrap_or_default();
        if state.closing && state.running.is_empty() && state.waiting.is_empty() {
            return Ok(Wait::skip_immediately());
        }
        let mut conditions = vec![
            FINISHED_TRANSLATIONS.at_least(1),
            CLOSE_REQUESTS.for_one(),
        ];
        if !state.closing && state.running.len() < MAX_RUNNING_PER_ACCOUNT {
            // Take at most as many documents as there are free slots.
            let free_slots = MAX_RUNNING_PER_ACCOUNT - state.running.len();
            conditions.push(WAITING_DOCUMENTS.range(Some(1), Some(free_slots)));
        }
        if !state.running.is_empty() {
            conditions.push(Timer::by_duration(CHECK_RUNNING_EVERY));
        }
        Ok(Wait::any_of(conditions))
    }

    fn execute(&self, context: &mut Context, account_id: Self::Input) -> HandlerResult<StepDecision> {
        let client = self.deps.client()?;
        let mut state = ACCOUNT_STATE.get(context)?.unwrap_or_default();

        for number in FINISHED_TRANSLATIONS.condition_results(context)? {
            state.running.retain(|running| running != &number);
        }

        if context.has_any_timer_fired() || state.running.len() >= MAX_RUNNING_PER_ACCOUNT {
            let mut ended = Vec::new();
            for number in &state.running {
                match client.describe_flow(&translation_flow_id(number)) {
                    Ok(info) if info.status != FlowStatus::Running => ended.push(number.clone()),
                    Err(SdkError::FlowNotFound { .. }) => ended.push(number.clone()),
                    _ => {}
                }
            }
            state.running.retain(|number| !ended.contains(number));
        }

        for offer in WAITING_DOCUMENTS.condition_results(context)? {
            state.waiting.retain(|number| number != &offer.submission_no);
            if state.closing {
                // Intake closed after this wait was set up: give the document back.
                tell_submission(
                    client,
                    &offer.submission_no,
                    offer.epoch,
                    SubmissionEventKind::Returned,
                )?;
                continue;
            }
            let flow_id = translation_flow_id(&offer.submission_no);
            client
                .start_flow_with_options(
                    &TranslationJobFlow::new(self.deps.clone()),
                    &flow_id,
                    TranslationRequest {
                        translation_no: offer.submission_no.clone(),
                        account_id: account_id.clone(),
                        customer_id: offer.customer_id.clone(),
                        document: offer.document.clone(),
                    },
                    StartFlowOptions::new()
                        .request_id(flow_id.clone())
                        .ignore_already_started(true),
                )
                .map_err(HandlerError::from_error)?;
            state.running.push(offer.submission_no.clone());
            tell_submission(client, &offer.submission_no, offer.epoch, SubmissionEventKind::Started)?;
        }

        let close_requested = !CLOSE_REQUESTS.condition_results(context)?.is_empty();
        ACCOUNT_STATE.set(context, state.clone())?;

        if close_requested {
            return Ok(StepDecision::go_to(
                &HandBackWaitingDocuments { deps: self.deps.clone() },
                account_id,
            ));
        }
        if state.closing && state.running.is_empty() && state.waiting.is_empty() {
            return Ok(StepDecision::force_complete(format!("account {account_id} closed")));
        }
        Ok(StepDecision::go_to(self, account_id))
    }
}

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Intake was closed: gives every waiting document back to its submission, which offers it again later."
struct HandBackWaitingDocuments {
    deps: Deps,
}

impl Step for HandBackWaitingDocuments {
    type Input = String;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(300))
            .execute_lock(ACCOUNT_STATE.lock())
            .execute_load_channel(&WAITING_DOCUMENTS)
    }

    fn execute(&self, context: &mut Context, account_id: Self::Input) -> HandlerResult<StepDecision> {
        let client = self.deps.client()?;
        let mut state = ACCOUNT_STATE.get(context)?.unwrap_or_default();
        for message in WAITING_DOCUMENTS.pending_messages(context)? {
            let offer = &message.value;
            tell_submission(client, &offer.submission_no, offer.epoch, SubmissionEventKind::Returned)?;
            WAITING_DOCUMENTS.delete(context, &message.message_id)?;
            state.waiting.retain(|number| number != &offer.submission_no);
        }
        ACCOUNT_STATE.set(context, state)?;
        Ok(StepDecision::go_to(
            &DispatchDocuments { deps: self.deps.clone() },
            account_id,
        ))
    }
}
