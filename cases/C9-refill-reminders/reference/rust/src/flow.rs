//! RefillReminderFlow: one run per prescription; reminders until a refill or STOP.

use std::sync::LazyLock;
use std::time::{Duration, UNIX_EPOCH};

use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerError, HandlerResult, PersistenceSchema,
    RetryPolicy, Rpc, RpcList, Step, StepDecision, StepList, StepOptions, Timer, Wait,
    WaitForFailurePolicy,
};
use serde::{Deserialize, Serialize};

use crate::reminder_time::parse_local_reminder_time;
use crate::sms_gateway::FakeSmsGateway;

pub const REMINDER_INTERVAL: Duration = Duration::from_secs(3 * 24 * 60 * 60);
const REMINDER_TEXT: &str =
    "Your prescription is ready for a refill. Reply STOP to end these reminders.";
pub const ENDED_BY_REFILL: &str = "refilled";
pub const ENDED_BY_OPT_OUT: &str = "opted-out";
const FLOW_ERROR_TYPE: &str = "RefillReminderFlow";

pub const RECORD_REFILL: Rpc<(), ()> = Rpc::new("RecordRefill");
pub const OPT_OUT_OF_REMINDERS: Rpc<(), ()> = Rpc::new("OptOutOfReminders");

pub static REMINDERS_SENT: LazyLock<Attribute<u64>> =
    LazyLock::new(|| Attribute::new("reminders-sent"));
pub static ENDED_BY: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("ended-by"));
pub static UNREADABLE_REMINDER_TIME: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("unreadable-time"));

pub static REFILLED: LazyLock<Channel<()>> = LazyLock::new(|| Channel::new("Refilled"));
pub static OPTED_OUT: LazyLock<Channel<()>> = LazyLock::new(|| Channel::new("OptedOut"));

/// The first turn carries the pharmacy's chosen time; later turns carry their reminder number.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderTurn {
    pub patient_phone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_reminder_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_number: Option<u64>,
}

#[derive(Default)]
pub struct RefillReminderFlow {
    send_refill_reminder: SendRefillReminder,
}

impl RefillReminderFlow {
    fn record_refill(&self, context: &mut Context) -> HandlerResult<()> {
        REFILLED.publish(context, ())
    }

    fn opt_out_of_reminders(&self, context: &mut Context) -> HandlerResult<()> {
        OPTED_OUT.publish(context, ())
    }
}

impl Flow for RefillReminderFlow {
    type StartInput = ReminderTurn;

    fn flow_type(&self) -> &'static str {
        "RefillReminderFlow"
    }

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.send_refill_reminder)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&REMINDERS_SENT)
            .attribute(&ENDED_BY)
            .attribute(&UNREADABLE_REMINDER_TIME)
            .channel(&REFILLED)
            .channel(&OPTED_OUT)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .procedure_without_input(RECORD_REFILL, Self::record_refill)
            .procedure_without_input(OPT_OUT_OF_REMINDERS, Self::opt_out_of_reminders)
    }
}

// dex:group group-id:reminders group-label:"Reminders"
// dex:explanation text:"Wait for the reminder time, a refill, or STOP, then send the reminder or end the reminders."
#[derive(Default)]
struct SendRefillReminder {
    sms: FakeSmsGateway,
}

impl Step for SendRefillReminder {
    type Input = ReminderTurn;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .wait_for_retry(RetryPolicy::new().maximum_attempts(2))
            .wait_for_failure(WaitForFailurePolicy::Proceed)
    }

    fn wait_for(&self, context: &mut Context, input: ReminderTurn) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            Timer::by_duration(reminder_delay(context, &input)?),
            REFILLED.for_one(),
            OPTED_OUT.for_one(),
        ]))
    }

    fn execute(&self, context: &mut Context, input: ReminderTurn) -> HandlerResult<StepDecision> {
        let reminder_number = input.reminder_number.unwrap_or(1);
        if context.wait_for_method_failed() {
            // The chosen time was unreadable: send this reminder now instead of failing or waiting.
            if input.first_reminder_at.is_some() {
                UNREADABLE_REMINDER_TIME.set(context, true)?;
            }
        } else if !context.has_any_timer_fired() {
            let ending = if REFILLED.condition_results(context)?.is_empty() {
                ENDED_BY_OPT_OUT
            } else {
                ENDED_BY_REFILL
            };
            ENDED_BY.set(context, ending.to_string())?;
            return Ok(StepDecision::graceful_complete(ending.to_string()));
        }
        let reference = format!("{}-reminder-{reminder_number}", context.flow_id());
        self.sms.send_text(&input.patient_phone, REMINDER_TEXT, &reference);
        REMINDERS_SENT.set(context, reminder_number)?;
        Ok(StepDecision::go_to(
            &SendRefillReminder::default(),
            ReminderTurn {
                patient_phone: input.patient_phone,
                first_reminder_at: None,
                reminder_number: Some(reminder_number + 1),
            },
        ))
    }
}

// Timers take a delay: measure from Dex's scheduling time for this WaitFor, never the Worker clock.
fn reminder_delay(context: &Context, turn: &ReminderTurn) -> HandlerResult<Duration> {
    let Some(first_reminder_at) = &turn.first_reminder_at else {
        return Ok(REMINDER_INTERVAL);
    };
    let first_reminder_millis = parse_local_reminder_time(first_reminder_at)
        .map_err(|error| HandlerError::new(FLOW_ERROR_TYPE, error.to_string()))?;
    let scheduled_millis = context
        .first_attempt_at()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since_epoch| since_epoch.as_millis() as i64);
    let delay_seconds = (first_reminder_millis - scheduled_millis + 999).div_euclid(1000);
    Ok(Duration::from_secs(delay_seconds.max(0) as u64))
}
