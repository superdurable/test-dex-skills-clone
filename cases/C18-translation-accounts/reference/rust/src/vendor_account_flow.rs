//! VendorAccountFlow: one long-lived run per vendor account. A fixed pool of 25 workers takes
//! waiting documents one at a time and runs each as a TranslateDocumentFlow.

use std::sync::{Arc, LazyLock};

use dex_sdk::{
    Attribute, Channel, Client, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, Rpc,
    RpcList, RpcResult, SdkError, Step, StepDecision, StepList, StepMovement, StepOptions, SubFlow,
    SubFlowOptions, SubFlowReusePolicy, Wait,
};

use crate::submit_document_flow::SubmitDocumentFlow;
use crate::translate_document_flow::TranslateDocumentFlow;
use crate::translation_document::{TranslationDocument, VendorAccountLoad};

/// The vendor allows 25 translations per account at the same time.
pub const TRANSLATION_WORKERS_PER_ACCOUNT: usize = 25;
/// Each account keeps at most 500 documents waiting.
pub const MAX_WAITING_DOCUMENTS: usize = 500;

static WAITING_DOCUMENTS: LazyLock<Channel<TranslationDocument>> =
    LazyLock::new(|| Channel::new("WaitingDocuments"));
// One notice per worker, so each idle worker can end after the intake closes.
static INTAKE_CLOSED_NOTICES: LazyLock<Channel<bool>> =
    LazyLock::new(|| Channel::new("IntakeClosedNotices"));
static INTAKE_CLOSED: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("IntakeClosed"));
static START_DOCUMENT_QUEUED: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("StartDocumentQueued"));
static TRANSLATIONS_IN_PROGRESS: LazyLock<Attribute<u64>> =
    LazyLock::new(|| Attribute::new("TranslationsInProgress"));

pub const OFFER_DOCUMENT: Rpc<TranslationDocument, bool> = Rpc::new("OfferDocument");
pub const CLOSE_INTAKE: Rpc<(), ()> = Rpc::new("CloseIntake");
pub const DESCRIBE_ACCOUNT_LOAD: Rpc<(), VendorAccountLoad> = Rpc::new("DescribeAccountLoad");

#[derive(Default)]
pub struct VendorAccountFlow {
    open_account_intake: OpenAccountIntake,
    take_next_document: TakeNextDocument,
    run_translation: RunTranslation,
    return_document_for_resubmission: ReturnDocumentForResubmission,
}

fn waiting_document_count(context: &Context) -> HandlerResult<usize> {
    let start_document_pending = !START_DOCUMENT_QUEUED.get(context)?.unwrap_or(false);
    Ok(WAITING_DOCUMENTS.size(context)? + usize::from(start_document_pending))
}

impl VendorAccountFlow {
    /// The Worker's instance; the Client's registry may use `VendorAccountFlow::default()`.
    pub fn new(client: Arc<Client>) -> Self {
        Self {
            return_document_for_resubmission: ReturnDocumentForResubmission {
                client: Some(client),
            },
            ..Self::default()
        }
    }

    /// Queues a document; false when 500 are waiting or the intake is closed, so the caller offers it again later.
    fn offer_document(
        &self,
        context: &mut Context,
        document: TranslationDocument,
    ) -> HandlerResult<RpcResult<bool>> {
        if INTAKE_CLOSED.get(context)?.unwrap_or(false) {
            return Ok(RpcResult::new(false));
        }
        if waiting_document_count(context)? >= MAX_WAITING_DOCUMENTS {
            return Ok(RpcResult::new(false));
        }
        WAITING_DOCUMENTS.publish(context, document)?;
        Ok(RpcResult::new(true))
    }

    /// Starts no new translation; running ones finish, and then the account run ends.
    fn close_intake(&self, context: &mut Context) -> HandlerResult<()> {
        if INTAKE_CLOSED.get(context)?.unwrap_or(false) {
            return Ok(());
        }
        INTAKE_CLOSED.set(context, true)?;
        for _ in 0..TRANSLATION_WORKERS_PER_ACCOUNT {
            INTAKE_CLOSED_NOTICES.publish(context, true)?;
        }
        Ok(())
    }

    /// Reads how many documents wait and how many are being translated.
    fn describe_account_load(
        &self,
        context: &mut Context,
    ) -> HandlerResult<RpcResult<VendorAccountLoad>> {
        Ok(RpcResult::new(VendorAccountLoad {
            waiting_documents: waiting_document_count(context)?,
            translations_in_progress: TRANSLATIONS_IN_PROGRESS.get(context)?.unwrap_or(0),
            intake_closed: INTAKE_CLOSED.get(context)?.unwrap_or(false),
        }))
    }
}

impl Flow for VendorAccountFlow {
    type StartInput = TranslationDocument;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_account_intake)
            .and(&self.take_next_document)
            .and(&self.run_translation)
            .and(&self.return_document_for_resubmission)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INTAKE_CLOSED)
            .attribute(&START_DOCUMENT_QUEUED)
            .attribute(&TRANSLATIONS_IN_PROGRESS)
            .channel(&WAITING_DOCUMENTS)
            .channel(&INTAKE_CLOSED_NOTICES)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(OFFER_DOCUMENT.lock(INTAKE_CLOSED.lock()), Self::offer_document)
            .procedure_without_input(CLOSE_INTAKE.lock(INTAKE_CLOSED.lock()), Self::close_intake)
            .function_without_input(DESCRIBE_ACCOUNT_LOAD, Self::describe_account_load)
    }
}

// dex:group group-id:open group-label:"Open intake"
// dex:explanation text:"Queue the document that opened the account and start the 25 translation workers."
#[derive(Default)]
struct OpenAccountIntake;

impl Step for OpenAccountIntake {
    type Input = TranslationDocument;

    // Same lock as the offer and close RPCs, so a close that arrived before this Step is kept.
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(INTAKE_CLOSED.lock())
    }

    fn execute(
        &self,
        context: &mut Context,
        first_document: Self::Input,
    ) -> HandlerResult<StepDecision> {
        // Convert the reserved slot into the queued document in this commit.
        WAITING_DOCUMENTS.publish(context, first_document)?;
        START_DOCUMENT_QUEUED.set(context, true)?;
        if INTAKE_CLOSED.get(context)?.is_none() {
            INTAKE_CLOSED.set(context, false)?;
        }
        TRANSLATIONS_IN_PROGRESS.set(context, 0)?;
        Ok(StepDecision::go_to_many(
            (0..TRANSLATION_WORKERS_PER_ACCOUNT).map(|_| StepMovement::to(&TakeNextDocument, ())),
        ))
    }
}

// dex:group group-id:translate group-label:"Translate documents"
// dex:explanation text:"Take the oldest waiting document and start its translation, or end once the intake is closed."
#[derive(Default)]
struct TakeNextDocument;

impl Step for TakeNextDocument {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_lock(INTAKE_CLOSED.lock())
            .execute_lock(TRANSLATIONS_IN_PROGRESS.lock())
    }

    fn wait_for(&self, _context: &mut Context, _input: ()) -> HandlerResult<Wait> {
        // Documents are declared first, so waiting documents are handed back before a worker ends.
        Ok(Wait::any_of([
            WAITING_DOCUMENTS.for_one(),
            INTAKE_CLOSED_NOTICES.for_one(),
        ]))
    }

    fn execute(&self, context: &mut Context, _input: ()) -> HandlerResult<StepDecision> {
        let Some(document) = WAITING_DOCUMENTS
            .condition_results(context)?
            .into_iter()
            .next()
        else {
            return Ok(StepDecision::graceful_complete(()));
        };
        if INTAKE_CLOSED.get(context)?.unwrap_or(false) {
            return Ok(StepDecision::go_to(
                &ReturnDocumentForResubmission::default(),
                document,
            ));
        }
        let in_progress = TRANSLATIONS_IN_PROGRESS.get(context)?.unwrap_or(0);
        TRANSLATIONS_IN_PROGRESS.set(context, in_progress + 1)?;
        Ok(StepDecision::go_to(&RunTranslation, document))
    }
}

// dex:group group-id:translate group-label:"Translate documents"
// dex:explanation text:"Run the document's translation job and wait until it ends."
#[derive(Default)]
struct RunTranslation;

impl Step for RunTranslation {
    type Input = TranslationDocument;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(TRANSLATIONS_IN_PROGRESS.lock())
    }

    fn wait_for(&self, _context: &mut Context, document: Self::Input) -> HandlerResult<Wait> {
        // A reopened account run generates the same child Flow IDs as the run before it; restart them
        // so a new document is translated instead of reusing an earlier document's completed result.
        let translation = SubFlow::run_with_options(
            &TranslateDocumentFlow::default(),
            document,
            SubFlowOptions::new().reuse_policy(SubFlowReusePolicy::AlwaysRestart),
        )
        .map_err(HandlerError::from_error)?;
        Ok(Wait::until(translation))
    }

    fn execute(&self, context: &mut Context, _document: Self::Input) -> HandlerResult<StepDecision> {
        let in_progress = TRANSLATIONS_IN_PROGRESS.get(context)?.unwrap_or(1);
        TRANSLATIONS_IN_PROGRESS.set(context, in_progress.saturating_sub(1))?;
        // After a close, TakeNextDocument starts no translation: it hands documents back or ends the worker.
        Ok(StepDecision::go_to(&TakeNextDocument, ()))
    }
}

// dex:group group-id:closing group-label:"Close intake"
// dex:explanation text:"Hand a document that was still waiting at the close to a new submission, so it is offered again."
#[derive(Default)]
struct ReturnDocumentForResubmission {
    client: Option<Arc<Client>>,
}

impl Step for ReturnDocumentForResubmission {
    type Input = TranslationDocument;

    fn execute(&self, context: &mut Context, document: Self::Input) -> HandlerResult<StepDecision> {
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| HandlerError::new("TranslationAccounts", "Dex client is not initialized"))?;
        // Stable per account run, so a retried attempt finds the submission it already started.
        let resubmission_flow_id =
            format!("{}-returned-{}", document.submission_number, context.run_id());
        match client.start_flow(&SubmitDocumentFlow::default(), &resubmission_flow_id, document) {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => {}
            Err(error) => return Err(HandlerError::from_error(error)),
        }
        Ok(StepDecision::go_to(&TakeNextDocument, ()))
    }
}
