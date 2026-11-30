//! One Flow per prescription: remind the patient to refill until the
//! prescription is refilled or the patient replies STOP.

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

use chrono::{DateTime, Utc};
use dex_sdk::{
    Attribute, AttributeIndex, Channel, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, RetryPolicy, Rpc, RpcList, RpcResult, Step, StepDecision, StepList,
    StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};

use super::schedule::{FirstReminder, plan_first_reminder};
use super::sms::{SmsGateway, SmsRequest, fixed_sms_gateway};

/// Reminders repeat at this fixed interval.
pub const REMINDER_INTERVAL: Duration = Duration::from_secs(3 * 24 * 3600);

pub const ENDED_BY_REFILL: &str = "REFILLED";
pub const ENDED_BY_PATIENT_STOP: &str = "PATIENT_STOP";

// ---- schema ---------------------------------------------------------------

// dex:indexed-attribute attribute-key:reminder-status index-key:keyword1 index-type:keyword value-type:string description:"Reminding, or what ended the reminders"
pub static REMINDER_STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| {
    Attribute::new("reminder-status").indexed(AttributeIndex::keyword().with_key("keyword1"))
});
// dex:indexed-attribute attribute-key:reminders-sent index-key:int1 index-type:int value-type:int64 description:"Reminders accepted by the SMS gateway"
pub static REMINDERS_SENT: LazyLock<Attribute<i64>> = LazyLock::new(|| {
    Attribute::new("reminders-sent").indexed(AttributeIndex::int().with_key("int1"))
});
pub static REMINDERS_FAILED: LazyLock<Attribute<i64>> =
    LazyLock::new(|| Attribute::new("reminders-failed"));
/// Set once, by whichever ending RPC is accepted first: REFILLED or PATIENT_STOP.
pub static END_REASON: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("end-reason"));
pub static FIRST_TIME_UNREADABLE: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("first-time-unreadable"));
pub static FIRST_REMINDER_NOTE: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("first-reminder-note"));
/// Wakes the waiting Step as soon as an ending is accepted.
pub static ENDINGS: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("endings"));

pub const RECORD_REFILL: Rpc<(), String> = Rpc::new("RecordRefill");
pub const RECORD_PATIENT_STOP: Rpc<(), String> = Rpc::new("RecordPatientStop");
pub const GET_DEX_SUMMARY: Rpc<(), HashMap<String, Json>> = Rpc::new("GetDexSummary");
pub const GET_DEX_DISPLAY: Rpc<(), HashMap<String, Json>> = Rpc::new("GetDexDisplay");

// ---- data -----------------------------------------------------------------

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ReminderRequest {
    pub prescription_id: String,
    /// Where the SMS goes. Never logged.
    pub patient_phone: String,
    /// Pharmacy-entered text such as `2026-12-01 09:00 Europe/Berlin`.
    pub first_reminder_local: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ReminderTurn {
    pub prescription_id: String,
    pub patient_phone: String,
    /// 1-based slot; also the SMS gateway reference suffix.
    pub number: u32,
    /// Seconds to wait before this reminder; zero means due now.
    pub delay_secs: u64,
}

impl ReminderTurn {
    fn next(&self) -> Self {
        Self {
            number: self.number + 1,
            delay_secs: REMINDER_INTERVAL.as_secs(),
            ..self.clone()
        }
    }
}

// ---- Flow -----------------------------------------------------------------

#[derive(Default)]
pub struct PrescriptionReminderFlow {
    plan_first_reminder: PlanFirstReminder,
    send_refill_reminder: SendRefillReminder,
    record_reminder_failure: RecordReminderFailure,
}

impl Flow for PrescriptionReminderFlow {
    type StartInput = ReminderRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.plan_first_reminder)
            .and(&self.send_refill_reminder)
            .and(&self.record_reminder_failure)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&REMINDER_STATUS)
            .attribute(&REMINDERS_SENT)
            .attribute(&REMINDERS_FAILED)
            .attribute(&END_REASON)
            .attribute(&FIRST_TIME_UNREADABLE)
            .attribute(&FIRST_REMINDER_NOTE)
            .channel(&ENDINGS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function_without_input(RECORD_REFILL.lock(END_REASON.lock()), Self::record_refill)
            .function_without_input(
                RECORD_PATIENT_STOP.lock(END_REASON.lock()),
                Self::record_patient_stop,
            )
            .function_without_input(GET_DEX_SUMMARY, Self::get_dex_summary)
            .function_without_input(GET_DEX_DISPLAY, Self::get_dex_display)
    }
}

/// Accepts the first ending only. The Execute that sends reminders holds the
/// same lock, so an accepted ending is always committed before any later send.
fn accept_ending(context: &mut Context, reason: &str) -> HandlerResult<RpcResult<String>> {
    if let Some(existing) = END_REASON.get(context)? {
        return Ok(RpcResult::new(existing));
    }
    END_REASON.set(context, reason.to_string())?;
    ENDINGS.publish(context, reason.to_string())?;
    Ok(RpcResult::new(reason.to_string()))
}

impl PrescriptionReminderFlow {
    fn record_refill(&self, context: &mut Context) -> HandlerResult<RpcResult<String>> {
        accept_ending(context, ENDED_BY_REFILL)
    }

    fn record_patient_stop(&self, context: &mut Context) -> HandlerResult<RpcResult<String>> {
        accept_ending(context, ENDED_BY_PATIENT_STOP)
    }

    // dex:field attribute-key:end-reason value-type:string editable:false description:"What ended the reminders"
    // dex:field attribute-key:first-reminder-note value-type:string editable:false description:"How the first reminder time was read"
    fn get_dex_summary(&self, context: &mut Context) -> HandlerResult<RpcResult<HashMap<String, Json>>> {
        let end_reason = END_REASON.get(context)?;
        let first_reminder_note = FIRST_REMINDER_NOTE.get(context)?;
        Ok(RpcResult::new(HashMap::from([
            ("end-reason".to_string(), json!(end_reason)),
            ("first-reminder-note".to_string(), json!(first_reminder_note)),
        ])))
    }

    // dex:field attribute-key:reminders-failed value-type:int64 editable:false description:"Reminder slots the gateway never accepted"
    // dex:field attribute-key:first-time-unreadable value-type:bool editable:false description:"The chosen first reminder time could not be read"
    // dex:field attribute-key:end-reason value-type:string editable:false description:"What ended the reminders"
    fn get_dex_display(&self, context: &mut Context) -> HandlerResult<RpcResult<HashMap<String, Json>>> {
        let reminders_failed = REMINDERS_FAILED.get(context)?;
        let first_time_unreadable = FIRST_TIME_UNREADABLE.get(context)?;
        let end_reason = END_REASON.get(context)?;
        Ok(RpcResult::new(HashMap::from([
            ("reminders-failed".to_string(), json!(reminders_failed)),
            ("first-time-unreadable".to_string(), json!(first_time_unreadable)),
            ("end-reason".to_string(), json!(end_reason)),
        ])))
    }
}

// ---- Steps ----------------------------------------------------------------

/// Reads the pharmacy's time text and decides when the first reminder is due.
// dex:group group-id:reminding group-label:"Reminding"
// dex:explanation text:"Reads the chosen first reminder time, or marks it unreadable and makes the first reminder due now."
#[derive(Default)]
pub struct PlanFirstReminder;

impl Step for PlanFirstReminder {
    type Input = ReminderRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        let started_at: DateTime<Utc> = context.flow_started_at().into();
        let delay_secs = match plan_first_reminder(&request.first_reminder_local, started_at) {
            FirstReminder::At { delay_secs, at } => {
                FIRST_TIME_UNREADABLE.set(context, false)?;
                FIRST_REMINDER_NOTE.set(context, format!("scheduled for {}", at.to_rfc3339()))?;
                delay_secs
            }
            FirstReminder::Unreadable { reason } => {
                FIRST_TIME_UNREADABLE.set(context, true)?;
                FIRST_REMINDER_NOTE.set(
                    context,
                    format!("unreadable chosen time '{}' ({reason}); first reminder sent right away", request.first_reminder_local),
                )?;
                0
            }
        };
        REMINDER_STATUS.set(context, "reminding".to_string())?;
        REMINDERS_SENT.set(context, 0)?;
        REMINDERS_FAILED.set(context, 0)?;
        Ok(StepDecision::go_to(
            &SendRefillReminder::default(),
            ReminderTurn {
                prescription_id: request.prescription_id,
                patient_phone: request.patient_phone,
                number: 1,
                delay_secs,
            },
        ))
    }
}

/// Waits for the reminder time or an ending, then sends one reminder.
// dex:group group-id:reminding group-label:"Reminding"
// dex:explanation text:"Waits until the reminder is due or the reminders end, then texts the patient once and schedules the next reminder three days later."
pub struct SendRefillReminder {
    gateway: SmsGateway,
}

impl Default for SendRefillReminder {
    fn default() -> Self {
        Self { gateway: fixed_sms_gateway }
    }
}

impl Step for SendRefillReminder {
    type Input = ReminderTurn;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            // Same lock as the ending RPCs: no ending can slip in between the
            // check below and the send.
            .execute_lock(END_REASON.lock())
            .execute_method_timeout(Duration::from_secs(30))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(5))
                    .maximum_attempts(5)
                    .total_duration(Duration::from_secs(10 * 60)),
            )
            .on_execute_failure_proceed_to(&RecordReminderFailure)
    }

    fn wait_for(&self, _context: &mut Context, turn: Self::Input) -> HandlerResult<Wait> {
        if turn.delay_secs == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([
            ENDINGS.for_one(),
            Timer::by_duration(Duration::from_secs(turn.delay_secs)),
        ]))
    }

    fn execute(&self, context: &mut Context, turn: Self::Input) -> HandlerResult<StepDecision> {
        if let Some(reason) = END_REASON.get(context)? {
            let status = if reason == ENDED_BY_REFILL { "refilled" } else { "stopped-by-patient" };
            REMINDER_STATUS.set(context, status.to_string())?;
            return Ok(StepDecision::force_complete(reason));
        }
        // The reference is fixed by the slot, so a retry after a gateway
        // timeout is dropped by the gateway if the first try got through.
        let request = SmsRequest {
            reference: format!("{}-reminder-{}", context.flow_id(), turn.number),
            to: turn.patient_phone.clone(),
            body: format!("Your prescription {} is due for a refill. Reply STOP to end reminders.", turn.prescription_id),
        };
        let receipt = (self.gateway)(&request)
            .map_err(|error| HandlerError::new("SmsGatewayFailure", format!("{error:?}")))?;
        if !receipt.accepted {
            return Err(HandlerError::new("SmsGatewayRejected", "gateway did not accept the reminder"));
        }
        let sent = REMINDERS_SENT.get(context)?.unwrap_or(0);
        REMINDERS_SENT.set(context, sent + 1)?;
        Ok(StepDecision::go_to(&SendRefillReminder::default(), turn.next()))
    }
}

/// Runs when a reminder could not be delivered after all retries.
// dex:group group-id:reminding group-label:"Reminding"
// dex:explanation text:"Counts a reminder the gateway never accepted and keeps the three-day schedule going."
#[derive(Default)]
pub struct RecordReminderFailure;

impl Step for RecordReminderFailure {
    type Input = ReminderTurn;

    fn execute(&self, context: &mut Context, turn: Self::Input) -> HandlerResult<StepDecision> {
        let failed = REMINDERS_FAILED.get(context)?.unwrap_or(0);
        REMINDERS_FAILED.set(context, failed + 1)?;
        context.record_event("reminder-not-delivered", turn.number)?;
        Ok(StepDecision::go_to(&SendRefillReminder::default(), turn.next()))
    }
}
