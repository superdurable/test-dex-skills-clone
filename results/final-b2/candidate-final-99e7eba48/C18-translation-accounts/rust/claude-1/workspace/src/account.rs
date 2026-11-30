//! One vendor account. Its Flow ID is `account-<n>`.
//!
//! The account owns its waiting list (a Channel, first in first out), its running translations
//! and its intake state. It starts at most 25 translations at a time, keeps at most 500 documents
//! waiting and refuses further ones. Closing the intake stops new starts, lets running
//! translations finish, hands waiting documents back to new submissions, and ends the Flow. A
//! document offered to an ended account starts a fresh run of it.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Channel, Context, Flow, FlowStatus, HandlerError, HandlerResult, IdReusePolicy,
    PersistenceSchema, RetryPolicy, Rpc, RpcList, RpcResult, SdkError, StartFlowOptions, Step,
    StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::deps::ClientHandle;
use crate::model::{
    translation_flow_id, Document, MAX_RUNNING_PER_ACCOUNT, MAX_WAITING_PER_ACCOUNT,
};
use crate::submission::{SubmissionFlow, SubmissionRequest};
use crate::translation::{TranslationJobFlow, TranslationRequest, TRANSLATION_TIMEOUT};

/// How often the account checks that its running translations still exist and are running.
/// A job stopped by an operator never reports, so this frees its slot.
const RECONCILE_INTERVAL: Duration = Duration::from_secs(300);

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub enum IntakeState {
    #[default]
    Open,
    Closing,
}

/// Intake state and waiting count change together, under one lock.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Intake {
    pub state: IntakeState,
    pub waiting: i64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum OfferOutcome {
    Accepted,
    Refused { reason: String },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum CloseOutcome {
    Closing,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AccountStart {
    pub account: u8,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AccountClosed {
    pub account: u8,
}

pub static INTAKE: LazyLock<Attribute<Intake>> = LazyLock::new(|| Attribute::new("intake"));
pub static RUNNING_TRANSLATIONS: LazyLock<Attribute<Vec<Document>>> =
    LazyLock::new(|| Attribute::new("running-translations"));
pub static WAITING_DOCUMENTS: LazyLock<Channel<Document>> =
    LazyLock::new(|| Channel::new("waiting-documents"));
pub static FINISHED_TRANSLATIONS: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("finished-translations"));
pub static CLOSE_REQUESTS: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("close-requests"));

pub const OFFER_DOCUMENT: Rpc<Document, OfferOutcome> = Rpc::new("OfferDocumentToAccount");
pub const CLOSE_ACCOUNT_INTAKE: Rpc<String, CloseOutcome> = Rpc::new("CloseAccountIntake");
pub const RECORD_TRANSLATION_FINISHED: Rpc<String, ()> = Rpc::new("RecordTranslationFinished");

pub struct AccountFlow {
    open_account: OpenAccount,
    run_translations: RunTranslations,
    reconcile_translations: ReconcileTranslations,
}

impl AccountFlow {
    pub fn new(client: ClientHandle) -> Self {
        Self {
            open_account: OpenAccount,
            run_translations: RunTranslations { client: client.clone() },
            reconcile_translations: ReconcileTranslations { client },
        }
    }

    /// Admission under the intake lock: the waiting list is bounded and refuses when full.
    fn offer_document(&self, context: &mut Context, document: Document) -> HandlerResult<RpcResult<OfferOutcome>> {
        let mut intake = INTAKE.get(context)?.unwrap_or_default();
        if intake.state != IntakeState::Open {
            return Ok(RpcResult::new(OfferOutcome::Refused {
                reason: "account intake is closed".to_string(),
            }));
        }
        if intake.waiting >= MAX_WAITING_PER_ACCOUNT {
            return Ok(RpcResult::new(OfferOutcome::Refused {
                reason: "waiting list is full".to_string(),
            }));
        }
        intake.waiting += 1;
        INTAKE.set(context, intake)?;
        WAITING_DOCUMENTS.publish(context, document)?;
        Ok(RpcResult::new(OfferOutcome::Accepted))
    }

    fn close_account_intake(&self, context: &mut Context, reason: String) -> HandlerResult<RpcResult<CloseOutcome>> {
        let mut intake = INTAKE.get(context)?.unwrap_or_default();
        intake.state = IntakeState::Closing;
        INTAKE.set(context, intake)?;
        CLOSE_REQUESTS.publish(context, reason)?;
        Ok(RpcResult::new(CloseOutcome::Closing))
    }

    fn record_translation_finished(&self, context: &mut Context, document_id: String) -> HandlerResult<()> {
        FINISHED_TRANSLATIONS.publish(context, document_id)
    }
}

impl Default for AccountFlow {
    fn default() -> Self {
        Self::new(ClientHandle::default())
    }
}

impl Flow for AccountFlow {
    type StartInput = AccountStart;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_account)
            .and(&self.run_translations)
            .and(&self.reconcile_translations)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INTAKE)
            .attribute(&RUNNING_TRANSLATIONS)
            .channel(&WAITING_DOCUMENTS)
            .channel(&FINISHED_TRANSLATIONS)
            .channel(&CLOSE_REQUESTS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(OFFER_DOCUMENT.lock(INTAKE.lock()), Self::offer_document)
            .function(CLOSE_ACCOUNT_INTAKE.lock(INTAKE.lock()), Self::close_account_intake)
            .procedure(RECORD_TRANSLATION_FINISHED, Self::record_translation_finished)
    }
}

/// Opens the intake and starts the two loops of the account.
#[derive(Default)]
struct OpenAccount;

// dex:group group-id:open-account group-label:"Open account"
// dex:explanation text:"Open the intake and start the translation and reconcile loops."
impl Step for OpenAccount {
    type Input = AccountStart;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(INTAKE.lock())
    }

    fn execute(&self, context: &mut Context, start: Self::Input) -> HandlerResult<StepDecision> {
        // An offer can arrive before this Step runs and already hold the intake.
        if INTAKE.get(context)?.is_none() {
            INTAKE.set(context, Intake::default())?;
        }
        RUNNING_TRANSLATIONS.set(context, Vec::new())?;
        Ok(StepDecision::go_to_many([
            StepMovement::to(&RunTranslations { client: ClientHandle::EMPTY }, ()),
            StepMovement::to(&ReconcileTranslations { client: ClientHandle::EMPTY }, start.account),
        ]))
    }
}

/// Starts waiting documents while slots are free, collects finished translations, and ends the
/// account after a closed intake has drained.
struct RunTranslations {
    client: ClientHandle,
}


// dex:group group-id:run-translations group-label:"Run translations"
// dex:explanation text:"Start waiting documents while slots are free, collect finished translations and end a drained closed account."
impl Step for RunTranslations {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(INTAKE.lock()).execute_retry(RetryPolicy::new().maximum_attempts(10))
    }

    fn wait_for(&self, context: &mut Context, _input: Self::Input) -> HandlerResult<Wait> {
        let intake = INTAKE.get(context)?.unwrap_or_default();
        let running = RUNNING_TRANSLATIONS.get(context)?.unwrap_or_default();
        let free = MAX_RUNNING_PER_ACCOUNT.saturating_sub(running.len());
        let mut conditions = vec![
            FINISHED_TRANSLATIONS.at_least(1),
            CLOSE_REQUESTS.at_least(1),
        ];
        match intake.state {
            // Take no more waiting documents than there are free slots.
            IntakeState::Open if free > 0 => {
                conditions.push(WAITING_DOCUMENTS.range(Some(1), Some(free)));
            }
            IntakeState::Open => {}
            // A closed intake starts nothing: waiting documents are handed back.
            IntakeState::Closing => conditions.push(WAITING_DOCUMENTS.at_least(1)),
        }
        Ok(Wait::any_of(conditions))
    }

    fn execute(&self, context: &mut Context, _input: Self::Input) -> HandlerResult<StepDecision> {
        let finished = FINISHED_TRANSLATIONS.condition_results(context)?;
        let documents = WAITING_DOCUMENTS.condition_results(context)?;
        CLOSE_REQUESTS.condition_results(context)?;

        let mut intake = INTAKE.get(context)?.unwrap_or_default();
        let mut running = RUNNING_TRANSLATIONS.get(context)?.unwrap_or_default();
        running.retain(|document| !finished.contains(&document.id));

        // Every document taken from the waiting list leaves it, whatever happens to it next.
        intake.waiting = (intake.waiting - documents.len() as i64).max(0);
        for document in documents {
            match intake.state {
                IntakeState::Open => {
                    if running.iter().any(|known| known.id == document.id) {
                        continue; // the same document offered twice
                    }
                    self.start_translation(context, &document)?;
                    running.push(document);
                }
                IntakeState::Closing => self.hand_back(context, document)?,
            }
        }
        let closing = intake.state == IntakeState::Closing;
        let drained = running.is_empty();
        INTAKE.set(context, intake)?;
        RUNNING_TRANSLATIONS.set(context, running)?;

        if closing && drained {
            // Ends the Flow only if nothing arrived meanwhile; otherwise it keeps draining.
            return Ok(StepDecision::force_complete_if_channels_empty(
                AccountClosed { account: account_number(context) },
                StepMovement::to(&RunTranslations { client: ClientHandle::EMPTY }, ()),
                [
                    WAITING_DOCUMENTS.when_empty(),
                    FINISHED_TRANSLATIONS.when_empty(),
                    CLOSE_REQUESTS.when_empty(),
                ],
            ));
        }
        Ok(StepDecision::go_to(&RunTranslations { client: ClientHandle::EMPTY }, ()))
    }
}

impl RunTranslations {
    /// The translation number is the Flow ID. The start is repeatable, so a retried Execute
    /// does not start a second job.
    fn start_translation(&self, context: &Context, document: &Document) -> HandlerResult<()> {
        let flow_id = translation_flow_id(&document.id);
        let request = TranslationRequest { document: document.clone(), account: account_number(context) };
        let options = StartFlowOptions::new()
            .request_id(format!("start:{flow_id}"))
            .ignore_already_started(true)
            .id_reuse_policy(IdReusePolicy::Disallow)
            .timeout(TRANSLATION_TIMEOUT);
        self.client
            .get()?
            .start_flow_with_options(&TranslationJobFlow::default(), &flow_id, request, options)
            .map(|_| ())
            .map_err(HandlerError::from_error)
    }

    /// A waiting document is never dropped: a new submission offers it again, and it reaches
    /// this account once the closed run has ended (a new run opens it again).
    fn hand_back(&self, context: &Context, document: Document) -> HandlerResult<()> {
        let flow_id = format!("submission-{}-after-{}", document.id, context.run_id());
        let options = StartFlowOptions::new()
            .request_id(format!("handback:{flow_id}"))
            .ignore_already_started(true)
            .id_reuse_policy(IdReusePolicy::Disallow);
        self.client
            .get()?
            .start_flow_with_options(
                &SubmissionFlow::default(),
                &flow_id,
                SubmissionRequest { document },
                options,
            )
            .map(|_| ())
            .map_err(HandlerError::from_error)
    }
}

/// The account number rides in the Flow ID `account-<n>`.
fn account_number(context: &Context) -> u8 {
    context.flow_id().rsplit('-').next().and_then(|n| n.parse().ok()).unwrap_or(0)
}

/// Finds running translations that closed without reporting, for example because an operator
/// stopped them, and releases their slots.
struct ReconcileTranslations {
    client: ClientHandle,
}


// dex:group group-id:run-translations group-label:"Run translations"
// dex:explanation text:"Release the slots of running translations that closed without reporting."
impl Step for ReconcileTranslations {
    type Input = u8;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_retry(RetryPolicy::new().maximum_attempts(5))
    }

    fn wait_for(&self, _context: &mut Context, _account: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(RECONCILE_INTERVAL)))
    }

    fn execute(&self, context: &mut Context, account: Self::Input) -> HandlerResult<StepDecision> {
        let running = RUNNING_TRANSLATIONS.get(context)?.unwrap_or_default();
        for document in running {
            let closed = match self.client.get()?.describe_flow(&translation_flow_id(&document.id)) {
                Ok(info) => info.status != FlowStatus::Running,
                Err(SdkError::FlowNotFound { .. }) => true,
                Err(error) => return Err(HandlerError::from_error(error)),
            };
            if closed {
                FINISHED_TRANSLATIONS.publish(context, document.id)?;
            }
        }
        Ok(StepDecision::go_to(&ReconcileTranslations { client: ClientHandle::EMPTY }, account))
    }
}
