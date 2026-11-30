//! One vendor account: an intake run with 25 slots, a bounded waiting list,
//! and a closable intake.

use std::sync::{Arc, LazyLock};

use dex_sdk::{
    Attribute, AttributeMap, Channel, Client, Condition, Context, Flow, HandlerResult,
    IdReusePolicy, PersistenceSchema, RetryPolicy, Rpc, RpcList, RpcResult, SdkError,
    StartFlowOptions, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::model::{
    AccountStatus, Document, MAX_RUNNING, MAX_WAITING, NEVER_GIVE_UP, WATCH_INTERVAL,
    handler_error, require_client, submission_flow_id, translation_number,
};
use crate::submission::SubmissionFlow;
use crate::translation::{DOCUMENT, STATUS, TranslationFlow};

/// True once the intake is closed. Admission and the slots' decisions share its lock.
pub static INTAKE_CLOSED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("intake-closed"));
/// Slot name -> translation number the slot is running.
pub static RUNNING: LazyLock<AttributeMap<String>> = LazyLock::new(|| AttributeMap::new("running"));
/// The waiting list.
pub static WAITING: LazyLock<Channel<Document>> = LazyLock::new(|| Channel::new("waiting"));
static CLOSE_REQUESTS: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("close-requests"));

/// Offers a document; false when the account refuses it (full or intake closed).
pub const SUBMIT_DOCUMENT: Rpc<Document, bool> = Rpc::new("SubmitDocument");
pub const CLOSE_INTAKE: Rpc<(), ()> = Rpc::new("CloseIntake");
pub const GET_ACCOUNT_STATUS: Rpc<(), AccountStatus> = Rpc::new("GetAccountStatus");

#[derive(Default)]
pub struct AccountFlow {
    open_intake: OpenIntake,
    take_document: TakeDocument,
    start_translation: StartTranslation,
    watch_translation: WatchTranslation,
    return_document: ReturnDocument,
    shut_down: ShutDown,
}

impl AccountFlow {
    pub fn new(client: Arc<Client>) -> Self {
        Self {
            open_intake: OpenIntake,
            take_document: TakeDocument,
            start_translation: StartTranslation {
                client: Some(Arc::clone(&client)),
            },
            watch_translation: WatchTranslation {
                client: Some(Arc::clone(&client)),
            },
            return_document: ReturnDocument {
                client: Some(client),
            },
            shut_down: ShutDown,
        }
    }

    fn submit_document(
        &self,
        context: &mut Context,
        document: Document,
    ) -> HandlerResult<RpcResult<bool>> {
        if INTAKE_CLOSED.get(context)?.unwrap_or(false) || WAITING.size(context)? >= MAX_WAITING {
            return Ok(RpcResult::new(false));
        }
        WAITING.publish(context, document)?;
        Ok(RpcResult::new(true))
    }

    fn close_intake(&self, context: &mut Context) -> HandlerResult<()> {
        if INTAKE_CLOSED.get(context)?.unwrap_or(false) {
            return Ok(());
        }
        INTAKE_CLOSED.set(context, true)?;
        CLOSE_REQUESTS.publish(context, "close".to_string())
    }

    fn get_account_status(&self, context: &mut Context) -> HandlerResult<RpcResult<AccountStatus>> {
        let closed = INTAKE_CLOSED.get(context)?.unwrap_or(false);
        Ok(RpcResult::new(AccountStatus {
            account: String::new(),
            state: if closed { "closing" } else { "open" }.to_string(),
            waiting: WAITING.size(context)?,
            translating: RUNNING.all_instance_keys(context)?.len(),
        }))
    }
}

impl Flow for AccountFlow {
    type StartInput = String;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_intake)
            .and(&self.take_document)
            .and(&self.start_translation)
            .and(&self.watch_translation)
            .and(&self.return_document)
            .and(&self.shut_down)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INTAKE_CLOSED)
            .attribute_map(&RUNNING)
            .channel(&WAITING)
            .channel(&CLOSE_REQUESTS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(
                SUBMIT_DOCUMENT
                    .lock(INTAKE_CLOSED.lock())
                    .load_channel(&WAITING),
                Self::submit_document,
            )
            .procedure_without_input(CLOSE_INTAKE.lock(INTAKE_CLOSED.lock()), Self::close_intake)
            .function_without_input(
                GET_ACCOUNT_STATUS
                    .load_channel(&WAITING)
                    .load_attribute_map(&RUNNING),
                Self::get_account_status,
            )
    }
}

/// What a slot works on.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SlotWork {
    pub slot: u32,
    pub document: Document,
    #[serde(default)]
    pub run_id: String,
}

fn slot_key(slot: u32) -> String {
    format!("slot-{slot}")
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Opens the account with its running slots and its close listener."
#[derive(Default)]
struct OpenIntake;

impl Step for OpenIntake {
    type Input = String;

    fn execute(&self, _context: &mut Context, _account: Self::Input) -> HandlerResult<StepDecision> {
        let mut movements: Vec<StepMovement> = (0..MAX_RUNNING)
            .map(|slot| StepMovement::to(&TakeDocument, slot))
            .collect();
        movements.push(StepMovement::to(&ShutDown, ()));
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Waits for the close request, then lets running translations finish and shuts the account down."
#[derive(Default)]
struct ShutDown;

impl Step for ShutDown {
    type Input = ();

    fn wait_for(&self, _context: &mut Context, _input: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(CLOSE_REQUESTS.for_one()))
    }

    fn execute(&self, _context: &mut Context, _input: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::graceful_complete(()))
    }
}

// dex:group group-id:slot group-label:"Slot"
// dex:explanation text:"A free slot takes the next waiting document and starts it, or hands it back when the intake is closed."
#[derive(Default)]
struct TakeDocument;

impl Step for TakeDocument {
    type Input = u32;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(INTAKE_CLOSED.lock())
    }

    fn wait_for(&self, _context: &mut Context, _slot: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            WAITING.for_one(),
            Condition::graceful_completion_requested(),
        ]))
    }

    fn execute(&self, context: &mut Context, slot: Self::Input) -> HandlerResult<StepDecision> {
        let Some(document) = WAITING.condition_results(context)?.into_iter().next() else {
            // Queue empty and the account is shutting down.
            return Ok(StepDecision::dead_end());
        };
        let work = SlotWork {
            slot,
            document,
            run_id: String::new(),
        };
        if INTAKE_CLOSED.get(context)?.unwrap_or(false) {
            return Ok(StepDecision::go_to(&ReturnDocument::default(), work));
        }
        RUNNING.set(context, &slot_key(slot), translation_number(&work.document.submission_number))?;
        Ok(StepDecision::go_to(&StartTranslation::default(), work))
    }
}

// dex:group group-id:slot group-label:"Slot"
// dex:explanation text:"Starts the document's translation job under its translation number."
#[derive(Default)]
struct StartTranslation {
    client: Option<Arc<Client>>,
}

impl Step for StartTranslation {
    type Input = SlotWork;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_retry(RetryPolicy::new().total_duration(NEVER_GIVE_UP))
            .on_execute_failure_proceed_to(&ReturnDocument::default())
    }

    fn execute(&self, context: &mut Context, mut work: Self::Input) -> HandlerResult<StepDecision> {
        let client = require_client(self.client.as_ref())?;
        let number = translation_number(&work.document.submission_number);
        let options = StartFlowOptions::new()
            .id_reuse_policy(IdReusePolicy::AllowIfPreviousFailed)
            .request_id(format!("start:{number}:{}", work.document.attempt))
            .ignore_already_started(true)
            .initial_attribute(&DOCUMENT, work.document.clone())
            .initial_attribute(&STATUS, "translating".to_string());
        match client.start_flow_with_options(
            &TranslationFlow::default(),
            &number,
            work.document.clone(),
            options,
        ) {
            Ok(run_id) => {
                work.run_id = run_id;
                Ok(StepDecision::go_to(&WatchTranslation::default(), work))
            }
            // Another request owns this translation number: it is not ours to track.
            Err(SdkError::FlowAlreadyStarted { .. }) => {
                RUNNING.delete(context, &slot_key(work.slot))?;
                Ok(StepDecision::go_to(&TakeDocument, work.slot))
            }
            Err(error) => Err(handler_error(error)),
        }
    }
}

// dex:group group-id:slot group-label:"Slot"
// dex:explanation text:"Keeps the slot busy until the started translation run has ended."
#[derive(Default)]
struct WatchTranslation {
    client: Option<Arc<Client>>,
}

impl Step for WatchTranslation {
    type Input = SlotWork;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_retry(RetryPolicy::new().total_duration(NEVER_GIVE_UP))
    }

    fn wait_for(&self, _context: &mut Context, _work: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(WATCH_INTERVAL)))
    }

    fn execute(&self, context: &mut Context, work: Self::Input) -> HandlerResult<StepDecision> {
        let client = require_client(self.client.as_ref())?;
        let number = translation_number(&work.document.submission_number);
        let running = match client.describe_flow(&number) {
            Ok(info) => info.run_id == work.run_id && info.status == dex_sdk::FlowStatus::Running,
            Err(SdkError::FlowNotFound { .. }) => false,
            Err(error) => return Err(handler_error(error)),
        };
        if running {
            return Ok(StepDecision::go_to(&WatchTranslation::default(), work));
        }
        RUNNING.delete(context, &slot_key(work.slot))?;
        Ok(StepDecision::go_to(&TakeDocument, work.slot))
    }
}

// dex:group group-id:slot group-label:"Slot"
// dex:explanation text:"Hands a document that did not start back to a new submission so it is offered again."
#[derive(Default)]
struct ReturnDocument {
    client: Option<Arc<Client>>,
}

impl Step for ReturnDocument {
    type Input = SlotWork;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_retry(RetryPolicy::new().total_duration(NEVER_GIVE_UP))
    }

    fn execute(&self, context: &mut Context, work: Self::Input) -> HandlerResult<StepDecision> {
        let client = require_client(self.client.as_ref())?;
        let mut document = work.document.clone();
        document.offer += 1;
        let flow_id = submission_flow_id(&document);
        match client.start_flow_with_options(
            &SubmissionFlow::default(),
            &flow_id,
            document,
            StartFlowOptions::new()
                .request_id(flow_id.clone())
                .ignore_already_started(true),
        ) {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => {}
            Err(error) => return Err(handler_error(error)),
        }
        RUNNING.delete(context, &slot_key(work.slot))?;
        Ok(StepDecision::go_to(&TakeDocument, work.slot))
    }
}
