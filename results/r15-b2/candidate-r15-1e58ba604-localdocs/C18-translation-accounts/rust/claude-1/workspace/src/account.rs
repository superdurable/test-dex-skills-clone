//! One long-lived Flow per vendor account: bounded waiting list, bounded running slots,
//! closable intake.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, AttributeMap, Channel, Condition, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, RetryPolicy, Rpc, RpcList, RpcResult, SdkError, StartFlowOptions, Step,
    StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};

use crate::job::BEGIN_TRANSLATION;
use crate::model::{
    AccountStatus, Delivery, MAX_RUNNING, MAX_WAITING, OfferReply, deps,
};
use crate::submission::{SubmissionFlow, SubmitInput};

/// True once operations closed the intake of this run.
pub static INTAKE_CLOSED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("intake-closed"));
/// Every document of this run that is waiting or running, keyed by delivery ID.
pub static DOCUMENTS: LazyLock<AttributeMap<String>> =
    LazyLock::new(|| AttributeMap::new("documents"));
static WAITING_LIST: LazyLock<Channel<Delivery>> = LazyLock::new(|| Channel::new("waiting-list"));
static CLOSE_REQUESTS: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("close-requests"));

const WAITING: &str = "waiting";
const RUNNING: &str = "running";

pub const OFFER_DOCUMENT: Rpc<Delivery, OfferReply> = Rpc::new("OfferDocument");
pub const CLOSE_ACCOUNT_INTAKE: Rpc<(), ()> = Rpc::new("CloseAccountIntake");
pub const GET_ACCOUNT_STATUS: Rpc<(), AccountStatus> = Rpc::new("GetAccountStatus");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AccountStart {
    pub account: String,
}

/// A document held by one of the account's slots.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SlotWork {
    pub slot: u32,
    pub delivery: Delivery,
}

#[derive(Default)]
pub struct AccountFlow {
    open_intake: OpenIntake,
    handle_request: HandleRequest,
    start_translation: StartTranslation,
    await_translation: AwaitTranslation,
    return_delivery: ReturnDelivery,
    close_intake: CloseIntake,
}

impl Flow for AccountFlow {
    type StartInput = AccountStart;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_intake)
            .and(&self.handle_request)
            .and(&self.start_translation)
            .and(&self.await_translation)
            .and(&self.return_delivery)
            .and(&self.close_intake)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INTAKE_CLOSED)
            .attribute_map(&DOCUMENTS)
            .channel(&WAITING_LIST)
            .channel(&CLOSE_REQUESTS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(
                OFFER_DOCUMENT.lock(INTAKE_CLOSED.lock()).load_attribute_map(&DOCUMENTS),
                Self::offer_document,
            )
            .procedure_without_input(
                CLOSE_ACCOUNT_INTAKE.lock(INTAKE_CLOSED.lock()),
                Self::close_account_intake,
            )
            .function_without_input(
                GET_ACCOUNT_STATUS.load_attribute_map(&DOCUMENTS),
                Self::get_account_status,
            )
    }
}

fn count_state(context: &Context, wanted: &str) -> HandlerResult<usize> {
    let mut count = 0;
    for key in DOCUMENTS.all_instance_keys(context)? {
        if DOCUMENTS.get(context, &key)?.as_deref() == Some(wanted) {
            count += 1;
        }
    }
    Ok(count)
}

impl AccountFlow {
    /// Admission. Idempotent per delivery ID; refuses (instead of growing) when the waiting
    /// list is full or the intake is closed.
    fn offer_document(
        &self,
        context: &mut Context,
        delivery: Delivery,
    ) -> HandlerResult<RpcResult<OfferReply>> {
        if DOCUMENTS.get(context, &delivery.delivery_id)?.is_some() {
            return Ok(RpcResult::new(OfferReply::Accepted));
        }
        if INTAKE_CLOSED.get(context)?.unwrap_or(false) {
            return Ok(RpcResult::new(OfferReply::Closed));
        }
        if count_state(context, WAITING)? >= MAX_WAITING {
            return Ok(RpcResult::new(OfferReply::Full));
        }
        DOCUMENTS.set(context, &delivery.delivery_id, WAITING.to_string())?;
        WAITING_LIST.publish(context, delivery)?;
        Ok(RpcResult::new(OfferReply::Accepted))
    }

    fn close_account_intake(&self, context: &mut Context) -> HandlerResult<()> {
        if INTAKE_CLOSED.get(context)?.unwrap_or(false) {
            return Ok(());
        }
        INTAKE_CLOSED.set(context, true)?;
        CLOSE_REQUESTS.publish(context, "close".to_string())
    }

    fn get_account_status(&self, context: &mut Context) -> HandlerResult<RpcResult<AccountStatus>> {
        Ok(RpcResult::new(AccountStatus {
            account: String::new(),
            waiting: count_state(context, WAITING)?,
            running: count_state(context, RUNNING)?,
            intake_closed: INTAKE_CLOSED.get(context)?.unwrap_or(false),
            state: "open".to_string(),
        }))
    }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Opens the account intake and starts its translation slots."
#[derive(Default)]
struct OpenIntake;

impl Step for OpenIntake {
    type Input = AccountStart;

    fn execute(&self, context: &mut Context, _input: AccountStart) -> HandlerResult<StepDecision> {
        INTAKE_CLOSED.set(context, false)?;
        let mut movements: Vec<StepMovement> = (0..MAX_RUNNING)
            .map(|slot| StepMovement::to(&HandleRequest, slot))
            .collect();
        movements.push(StepMovement::to(&CloseIntake, ()));
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:slots group-label:"Slots"
// dex:explanation text:"One slot takes the next waiting document, unless the intake is closed."
#[derive(Default)]
struct HandleRequest;

impl Step for HandleRequest {
    type Input = u32;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(INTAKE_CLOSED.lock())
    }

    fn wait_for(&self, _context: &mut Context, _slot: u32) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            WAITING_LIST.for_one(),
            Condition::graceful_completion_requested(),
        ]))
    }

    fn execute(&self, context: &mut Context, slot: u32) -> HandlerResult<StepDecision> {
        let taken = WAITING_LIST.condition_results(context)?;
        let Some(delivery) = taken.into_iter().next() else {
            // Only the closing of the intake requests completion: an idle slot ends.
            return Ok(StepDecision::dead_end());
        };
        let work = SlotWork { slot, delivery };
        if INTAKE_CLOSED.get(context)?.unwrap_or(false) {
            return Ok(StepDecision::go_to(&ReturnDelivery, work));
        }
        DOCUMENTS.set(context, &work.delivery.delivery_id, RUNNING.to_string())?;
        Ok(StepDecision::go_to(&StartTranslation, work))
    }
}

fn release_slot(context: &mut Context, work: &SlotWork) -> HandlerResult<StepDecision> {
    DOCUMENTS.delete(context, &work.delivery.delivery_id)?;
    Ok(StepDecision::go_to(&HandleRequest, work.slot))
}

// dex:group group-id:slots group-label:"Slots"
// dex:explanation text:"Tells the translation job that its slot is ready."
#[derive(Default)]
struct StartTranslation;

impl Step for StartTranslation {
    type Input = SlotWork;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(120))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(2))
                    .maximum_interval(Duration::from_secs(60))
                    .total_duration(Duration::from_secs(3600)),
            )
            .on_execute_failure_proceed_to(&ReturnDelivery)
    }

    fn execute(&self, context: &mut Context, work: SlotWork) -> HandlerResult<StepDecision> {
        let job_id = &work.delivery.document.translation_number;
        match deps().client.invoke_rpc(
            job_id,
            BEGIN_TRANSLATION,
            work.delivery.delivery_id.clone(),
        ) {
            Ok(()) => Ok(StepDecision::go_to(&AwaitTranslation, work)),
            // The job was stopped (or is already over): the slot is free again.
            Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => {
                release_slot(context, &work)
            }
            Err(error) => Err(HandlerError::from_error(error)),
        }
    }
}

// dex:group group-id:slots group-label:"Slots"
// dex:explanation text:"Holds the slot until the translation job has ended."
#[derive(Default)]
struct AwaitTranslation;

impl Step for AwaitTranslation {
    type Input = SlotWork;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_method_timeout(Duration::from_secs(300))
    }

    fn execute(&self, context: &mut Context, work: SlotWork) -> HandlerResult<StepDecision> {
        let job_id = work.delivery.document.translation_number.clone();
        match deps()
            .client
            .wait_for_flow_with_timeout(&job_id, Duration::from_secs(30))
        {
            Ok(_) => release_slot(context, &work),
            Err(SdkError::RequestTimeout { .. } | SdkError::LongPollTimeout { .. }) => {
                if context.is_cancelled() {
                    return Ok(StepDecision::dead_end());
                }
                Ok(StepDecision::go_to(self, work))
            }
            Err(SdkError::FlowNotFound { .. }) => release_slot(context, &work),
            Err(error) => Err(HandlerError::from_error(error)),
        }
    }
}

// dex:group group-id:close group-label:"Close"
// dex:explanation text:"Hands a document back so it is offered again; nothing is lost."
#[derive(Default)]
struct ReturnDelivery;

impl Step for ReturnDelivery {
    type Input = SlotWork;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(120))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(2))
                    .maximum_interval(Duration::from_secs(60)),
            )
    }

    fn execute(&self, context: &mut Context, work: SlotWork) -> HandlerResult<StepDecision> {
        let mut delivery = work.delivery.clone();
        delivery.delivery_id = format!(
            "{}-return-{}",
            work.delivery.document.translation_number,
            context.run_id()
        );
        let input = SubmitInput {
            delivery: delivery.clone(),
            ensure_job: false,
            round: 0,
            delay_secs: 0,
        };
        let options = StartFlowOptions::new()
            .request_id(delivery.delivery_id.clone())
            .ignore_already_started(true);
        match deps().client.start_flow_with_options(
            &SubmissionFlow::default(),
            &delivery.delivery_id,
            input,
            options,
        ) {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => {}
            Err(error) => return Err(HandlerError::from_error(error)),
        }
        release_slot(context, &work)
    }
}

// dex:group group-id:close group-label:"Close"
// dex:explanation text:"After a close request, lets running translations finish and shuts down."
#[derive(Default)]
struct CloseIntake;

impl Step for CloseIntake {
    type Input = ();

    fn wait_for(&self, _context: &mut Context, _input: ()) -> HandlerResult<Wait> {
        Ok(Wait::until(CLOSE_REQUESTS.for_one()))
    }

    fn execute(&self, _context: &mut Context, _input: ()) -> HandlerResult<StepDecision> {
        Ok(StepDecision::graceful_complete("closed".to_string()))
    }
}

/// Starts a new run of an account Flow (used when the account is shut down or never opened).
pub fn open_account(account: &str) -> Result<(), SdkError> {
    let flow_id = crate::model::account_flow_id(account);
    let options =
        StartFlowOptions::new().id_reuse_policy(dex_sdk::IdReusePolicy::AllowIfNotRunning);
    match deps().client.start_flow_with_options(
        &AccountFlow::default(),
        &flow_id,
        AccountStart { account: account.to_string() },
        options,
    ) {
        Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => Ok(()),
        Err(error) => Err(error),
    }
}
