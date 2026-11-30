use crate::model::*;
use crate::translation::{GRANT_SLOT, RETURN_DOCUMENT};
use dex_sdk::*;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

/// Only a lock key: serializes admission RPCs (submit and close) with each other, never with Steps,
/// so a burst of submissions cannot starve the slot Steps.
pub static ADMISSION_GATE: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("admission-gate"));
/// The waiting count is the number of pending messages in QUEUE; RUNNING and SLOTS_ALIVE are
/// changed by slot Steps under the CLOSING lock, which the close RPC also takes.
pub static RUNNING: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("running"));
pub static SLOTS_ALIVE: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("slots-alive"));
pub static CLOSING: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("closing"));
pub static QUEUE: LazyLock<Channel<QueuedDoc>> = LazyLock::new(|| Channel::new("waiting-documents"));
pub static WAKE: LazyLock<Channel<u8>> = LazyLock::new(|| Channel::new("wake-idle-slots"));

pub const SUBMIT_DOCUMENT: Rpc<QueuedDoc, SubmitReply> = Rpc::new("SubmitDocument");
pub const CLOSE_INTAKE: Rpc<(), bool> = Rpc::new("CloseIntake");
pub const GET_ACCOUNT_LOAD: Rpc<(), AccountLoad> = Rpc::new("GetAccountLoad");

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AccountLoad {
    pub waiting: i64,
    pub translating: i64,
    pub closing: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AccountStart {
    pub account: String,
}

pub struct VendorAccountFlow {
    launch: LaunchSlots,
    take: TakeDocument,
    grant: GrantSlot,
    await_translation: AwaitTranslation,
    finish: FinishSlot,
    return_document: ReturnDocument,
    await_stopped: AwaitSlotsStopped,
    return_waiting: ReturnWaitingDocuments,
}

impl VendorAccountFlow {
    pub fn new(client: Option<Arc<Client>>) -> Self {
        Self {
            launch: LaunchSlots,
            take: TakeDocument,
            grant: GrantSlot { client: client.clone() },
            await_translation: AwaitTranslation { client: client.clone() },
            finish: FinishSlot,
            return_document: ReturnDocument { client: client.clone() },
            await_stopped: AwaitSlotsStopped,
            return_waiting: ReturnWaitingDocuments { client },
        }
    }

    /// Admission: refuses when the waiting list is full or the intake is closing.
    fn submit_document(&self, context: &mut Context, doc: QueuedDoc) -> HandlerResult<RpcResult<SubmitReply>> {
        if CLOSING.get(context)?.unwrap_or(false) {
            return Ok(RpcResult::new(SubmitReply::Closing));
        }
        if QUEUE.size(context)? as i64 >= MAX_WAITING {
            return Ok(RpcResult::new(SubmitReply::Full));
        }
        QUEUE.publish(context, doc)?;
        Ok(RpcResult::new(SubmitReply::Accepted))
    }

    fn get_account_load(&self, context: &mut Context) -> HandlerResult<RpcResult<AccountLoad>> {
        Ok(RpcResult::new(AccountLoad {
            waiting: QUEUE.size(context)? as i64,
            translating: RUNNING.get(context)?.unwrap_or(0),
            closing: CLOSING.get(context)?.unwrap_or(false),
        }))
    }

    /// Stops new translations; running ones finish, then the account shuts down.
    fn close_intake(&self, context: &mut Context) -> HandlerResult<RpcResult<bool>> {
        if CLOSING.get(context)?.unwrap_or(false) {
            return Ok(RpcResult::new(false));
        }
        CLOSING.set(context, true)?;
        for _ in 0..MAX_RUNNING {
            WAKE.publish(context, 1)?;
        }
        Ok(RpcResult::new(true).then(StepMovement::to(&self.await_stopped, ())))
    }
}

impl Flow for VendorAccountFlow {
    type StartInput = AccountStart;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.launch)
            .and(&self.take)
            .and(&self.grant)
            .and(&self.await_translation)
            .and(&self.finish)
            .and(&self.return_document)
            .and(&self.await_stopped)
            .and(&self.return_waiting)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ADMISSION_GATE)
            .attribute(&RUNNING)
            .attribute(&SLOTS_ALIVE)
            .attribute(&CLOSING)
            .channel(&QUEUE)
            .channel(&WAKE)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(
                SUBMIT_DOCUMENT.lock(ADMISSION_GATE.lock()).load_channel(&QUEUE),
                Self::submit_document,
            )
            .function_without_input(
                CLOSE_INTAKE.lock(ADMISSION_GATE.lock()).lock(CLOSING.lock()),
                Self::close_intake,
            )
            .function_without_input(GET_ACCOUNT_LOAD.load_channel(&QUEUE), Self::get_account_load)
    }
}

fn client_of(client: &Option<Arc<Client>>) -> HandlerResult<&Arc<Client>> {
    client.as_ref().ok_or_else(|| HandlerError::new("config", "no client"))
}

fn is_gone(error: &SdkError) -> bool {
    matches!(
        error,
        SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. } | SdkError::FlowClosing { .. }
    )
}

/// Starts one slot Step per allowed concurrent translation.
#[derive(Default)]
pub struct LaunchSlots;
impl Step for LaunchSlots {
    type Input = AccountStart;
    fn execute(&self, _context: &mut Context, _input: AccountStart) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to_many((0..MAX_RUNNING).map(|_| StepMovement::to(&TakeDocument, ()))))
    }
}

/// An idle slot: waits for the next waiting document, or for the intake to close.
#[derive(Default)]
pub struct TakeDocument;
impl Step for TakeDocument {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(CLOSING.lock())
    }

    fn wait_for(&self, _context: &mut Context, _input: ()) -> HandlerResult<Wait> {
        // Declared first so that a close wins over a waiting document.
        Ok(Wait::any_of([WAKE.for_one(), QUEUE.for_one()]))
    }

    fn execute(&self, context: &mut Context, _input: ()) -> HandlerResult<StepDecision> {
        if !WAKE.condition_results(context)?.is_empty() {
            let alive = SLOTS_ALIVE.get(context)?.unwrap_or(0);
            SLOTS_ALIVE.set(context, alive - 1)?;
            return Ok(StepDecision::dead_end());
        }
        let doc = QUEUE
            .condition_results(context)?
            .into_iter()
            .next()
            .ok_or_else(|| HandlerError::new("state", "no document taken"))?;
        if CLOSING.get(context)?.unwrap_or(false) {
            return Ok(StepDecision::go_to(&ReturnDocument::default(), doc));
        }
        let running = RUNNING.get(context)?.unwrap_or(0);
        RUNNING.set(context, running + 1)?;
        Ok(StepDecision::go_to(&GrantSlot::default(), doc))
    }
}

/// Tells the document's translation job that it may run now. Holds no lock during the call.
#[derive(Default)]
pub struct GrantSlot {
    client: Option<Arc<Client>>,
}
impl Step for GrantSlot {
    type Input = QueuedDoc;
    fn execute(&self, _context: &mut Context, doc: QueuedDoc) -> HandlerResult<StepDecision> {
        let client = client_of(&self.client)?;
        let options = RpcInvokeOptions::new()
            .request_id(format!("grant-{}-{}", doc.number, doc.epoch))
            .run_id(doc.run_id.clone());
        match client.invoke_rpc_with_options(&doc.number, GRANT_SLOT, doc.epoch, options) {
            Ok(true) => Ok(StepDecision::go_to(&AwaitTranslation::default(), doc)),
            // Stopped, replaced by a newer run, or a repeated entry: the slot is not used.
            Ok(false) => Ok(StepDecision::go_to(&FinishSlot, true)),
            Err(error) if is_gone(&error) => Ok(StepDecision::go_to(&FinishSlot, true)),
            Err(error) => Err(HandlerError::from_error(error)),
        }
    }
}

/// Holds the slot until the translation job's run is closed (completed, failed, or stopped).
#[derive(Default)]
pub struct AwaitTranslation {
    client: Option<Arc<Client>>,
}
impl Step for AwaitTranslation {
    type Input = QueuedDoc;

    fn wait_for(&self, _context: &mut Context, _doc: QueuedDoc) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(POLL_INTERVAL)))
    }

    fn execute(&self, _context: &mut Context, doc: QueuedDoc) -> HandlerResult<StepDecision> {
        let client = client_of(&self.client)?;
        match client.describe_flow_run(&doc.number, &doc.run_id) {
            Ok(info) if info.status == FlowStatus::Running => {
                Ok(StepDecision::go_to(&AwaitTranslation::default(), doc))
            }
            Ok(_) => Ok(StepDecision::go_to(&FinishSlot, true)),
            Err(error) if is_gone(&error) => Ok(StepDecision::go_to(&FinishSlot, true)),
            Err(error) => Err(HandlerError::from_error(error)),
        }
    }
}

/// Frees the slot (input: whether it was counted as running) and takes the next document,
/// unless the intake is closing, in which case the slot ends.
#[derive(Default)]
pub struct FinishSlot;
impl Step for FinishSlot {
    type Input = bool;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(CLOSING.lock())
    }

    fn execute(&self, context: &mut Context, was_running: bool) -> HandlerResult<StepDecision> {
        if was_running {
            let running = RUNNING.get(context)?.unwrap_or(0);
            RUNNING.set(context, (running - 1).max(0))?;
        }
        if CLOSING.get(context)?.unwrap_or(false) {
            let alive = SLOTS_ALIVE.get(context)?.unwrap_or(0);
            SLOTS_ALIVE.set(context, alive - 1)?;
            return Ok(StepDecision::dead_end());
        }
        Ok(StepDecision::go_to(&TakeDocument, ()))
    }
}

/// Hands a document back to its translation job, which offers it again later.
#[derive(Default)]
pub struct ReturnDocument {
    client: Option<Arc<Client>>,
}
impl Step for ReturnDocument {
    type Input = QueuedDoc;
    fn execute(&self, _context: &mut Context, doc: QueuedDoc) -> HandlerResult<StepDecision> {
        give_back(client_of(&self.client)?, &doc)?;
        Ok(StepDecision::go_to(&FinishSlot, false))
    }
}

fn give_back(client: &Client, doc: &QueuedDoc) -> HandlerResult<()> {
    let options = RpcInvokeOptions::new()
        .request_id(format!("return-{}-{}", doc.number, doc.epoch))
        .run_id(doc.run_id.clone());
    match client.invoke_rpc_with_options(&doc.number, RETURN_DOCUMENT, doc.epoch, options) {
        Ok(_) => Ok(()),
        Err(error) if is_gone(&error) => Ok(()),
        Err(error) => Err(HandlerError::from_error(error)),
    }
}

/// Close, part 1: waits until every slot has finished its running translation and ended.
#[derive(Default)]
pub struct AwaitSlotsStopped;
impl Step for AwaitSlotsStopped {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(CLOSING.lock())
    }

    fn wait_for(&self, _context: &mut Context, _input: ()) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(Duration::from_secs(2))))
    }

    fn execute(&self, context: &mut Context, _input: ()) -> HandlerResult<StepDecision> {
        if SLOTS_ALIVE.get(context)?.unwrap_or(0) > 0 {
            return Ok(StepDecision::go_to(&AwaitSlotsStopped, ()));
        }
        Ok(StepDecision::go_to(&ReturnWaitingDocuments::default(), ()))
    }
}

/// Close, part 2: gives every document still waiting back to its job, then shuts the account down.
#[derive(Default)]
pub struct ReturnWaitingDocuments {
    client: Option<Arc<Client>>,
}
impl Step for ReturnWaitingDocuments {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_load_channel(&QUEUE)
    }

    fn wait_for(&self, _context: &mut Context, _input: ()) -> HandlerResult<Wait> {
        Ok(Wait::until(QUEUE.at_most(50)))
    }

    fn execute(&self, context: &mut Context, _input: ()) -> HandlerResult<StepDecision> {
        let client = client_of(&self.client)?;
        for doc in QUEUE.condition_results(context)? {
            give_back(client, &doc)?;
        }
        Ok(StepDecision::force_complete_if_channels_empty(
            "intake closed".to_string(),
            StepMovement::to(&ReturnWaitingDocuments::default(), ()),
            [QUEUE.when_empty()],
        ))
    }
}
