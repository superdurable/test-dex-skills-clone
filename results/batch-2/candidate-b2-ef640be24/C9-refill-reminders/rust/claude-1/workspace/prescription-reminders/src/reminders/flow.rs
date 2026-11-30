//! One durable Flow per prescription: remind every 3 days until a refill or STOP.
//!
//! Decisions live here: the Flow parses the entered time, picks the delay, owns
//! the ending reason and the reminder count. The caller only supplies facts.
use std::sync::LazyLock;
use std::time::{Duration, UNIX_EPOCH};

use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, RetryPolicy,
    Rpc, RpcList, RpcResult, Step, StepDecision, StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use super::schedule::parse_first_reminder;
use crate::gateway;

pub const REMINDER_INTERVAL: Duration = Duration::from_secs(3 * 24 * 3600);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ReminderRequest {
    pub prescription_id: String,
    pub patient_phone: String,
    pub message: String,
    /// As typed by the pharmacy, e.g. "2026-12-01 09:00 Europe/Berlin".
    pub first_reminder_at: String,
}

/// Why reminders ended. Written once, by the first accepted request.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum EndReason {
    Refilled,
    PatientRepliedStop,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum FirstReminderTime {
    /// Readable. `utc_unix_seconds` is when the first reminder is due.
    Chosen { utc_unix_seconds: i64 },
    /// Unreadable: the first reminder went out right away. Pharmacist sees why.
    Unreadable { entered: String, reason: String },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ReminderState {
    pub first_reminder_time: FirstReminderTime,
    /// Reminders the gateway accepted. Bounded: a counter, never a list.
    pub reminders_sent: u64,
    /// Reminder slots whose sending kept failing; each is tried again next cycle.
    pub send_failures: u64,
    pub last_reference: Option<String>,
    pub last_failure: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Cycle {
    /// 0 sends now; otherwise wait this long first.
    pub delay_seconds: u64,
    pub request: ReminderRequest,
}

pub static REMINDER_STATE: LazyLock<Attribute<ReminderState>> =
    LazyLock::new(|| Attribute::new("reminder-state"));
/// Written only by the EndReminders RPC; read (under lock) by every send.
pub static END_REASON: LazyLock<Attribute<EndReason>> = LazyLock::new(|| Attribute::new("end-reason"));
/// Wakes the waiting Step. The reason itself lives in END_REASON.
pub static END_SIGNAL: LazyLock<Channel<()>> = LazyLock::new(|| Channel::new("end-signal"));

pub const END_REMINDERS: Rpc<EndReason, EndReason> = Rpc::new("EndReminders");

#[derive(Default)]
pub struct PrescriptionReminderFlow {
    plan_first_reminder: PlanFirstReminder,
    send_reminder: SendReminder,
    record_send_failure: RecordSendFailure,
}

impl PrescriptionReminderFlow {
    /// The first accepted reason wins; a later one returns it unchanged.
    /// The lock on END_REASON makes this atomic with respect to a send in flight:
    /// once this returns, no send that has not yet started can happen.
    fn end_reminders(&self, context: &mut Context, reason: EndReason) -> HandlerResult<RpcResult<EndReason>> {
        if let Some(existing) = END_REASON.get(context)? {
            return Ok(RpcResult::new(existing));
        }
        END_REASON.set(context, reason)?;
        END_SIGNAL.publish(context, ())?;
        Ok(RpcResult::new(reason))
    }
}

impl Flow for PrescriptionReminderFlow {
    type StartInput = ReminderRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.plan_first_reminder)
            .and(&self.send_reminder)
            .and(&self.record_send_failure)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&REMINDER_STATE)
            .attribute(&END_REASON)
            .channel(&END_SIGNAL)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function(END_REMINDERS.lock(END_REASON.lock()), Self::end_reminders)
    }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Read the entered first reminder time and choose when the first reminder goes out."
#[derive(Default)]
struct PlanFirstReminder;

impl Step for PlanFirstReminder {
    type Input = ReminderRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        // Flow start time is durable, so a retry computes the same delay.
        let started = context
            .flow_started_at()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_secs() as i64)
            .unwrap_or(0);
        let (first_reminder_time, delay_seconds) = match parse_first_reminder(&request.first_reminder_at) {
            Ok(due) => (
                FirstReminderTime::Chosen { utc_unix_seconds: due },
                (due - started).max(0) as u64,
            ),
            // Unreadable text must not fail or stick the prescription: remind now.
            Err(reason) => (
                FirstReminderTime::Unreadable { entered: request.first_reminder_at.clone(), reason },
                0,
            ),
        };
        REMINDER_STATE.set(
            context,
            ReminderState {
                first_reminder_time,
                reminders_sent: 0,
                send_failures: 0,
                last_reference: None,
                last_failure: None,
            },
        )?;
        Ok(StepDecision::go_to(&SendReminder, Cycle { delay_seconds, request }))
    }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Wait for the next reminder time or an ending request, then text the patient once and wait again."
#[derive(Default)]
pub struct SendReminder;

impl Step for SendReminder {
    type Input = Cycle;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(30))
            // Same reference on every retry, so the gateway drops repeats.
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(5))
                    .backoff_coefficient(2.0)
                    .maximum_interval(Duration::from_secs(15 * 60))
                    .total_duration(Duration::from_secs(6 * 3600)),
            )
            .execute_lock(END_REASON.lock())
            .on_execute_failure_proceed_to(&RecordSendFailure)
    }

    fn wait_for(&self, _context: &mut Context, cycle: Self::Input) -> HandlerResult<Wait> {
        if cycle.delay_seconds == 0 {
            return Ok(Wait::skip_immediately());
        }
        // The ending signal is declared first so it wins when both are ready.
        Ok(Wait::any_of([
            END_SIGNAL.for_one(),
            Timer::by_duration(Duration::from_secs(cycle.delay_seconds)).with_id("next-reminder"),
        ]))
    }

    fn execute(&self, context: &mut Context, cycle: Self::Input) -> HandlerResult<StepDecision> {
        // Checked under the END_REASON lock, so an accepted end can never be missed.
        if let Some(reason) = END_REASON.get(context)? {
            return Ok(StepDecision::graceful_complete(format!("{reason:?}")));
        }
        if cycle.delay_seconds != 0 && !context.has_any_timer_fired() {
            return Ok(StepDecision::go_to(&SendReminder, cycle));
        }
        let mut state = REMINDER_STATE.get_required(context)?;
        // Derived from committed state only: stable across retries and recovery.
        let reference = format!("{}-reminder-{}", context.flow_id(), state.reminders_sent + 1);
        gateway::send_sms(&reference, &cycle.request.patient_phone, &cycle.request.message)
            .map_err(HandlerError::from_error)?;
        state.reminders_sent += 1;
        state.last_reference = Some(reference);
        REMINDER_STATE.set(context, state)?;
        Ok(StepDecision::go_to(
            &SendReminder,
            Cycle { delay_seconds: REMINDER_INTERVAL.as_secs(), ..cycle },
        ))
    }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Record that sending kept failing and try again at the next reminder time."
#[derive(Default)]
struct RecordSendFailure;

impl Step for RecordSendFailure {
    type Input = Cycle;

    fn execute(&self, context: &mut Context, cycle: Self::Input) -> HandlerResult<StepDecision> {
        let detail = context
            .recovery_error()
            .map(|error| format!("{}: {}", error.error_type(), error.detail()))
            .unwrap_or_else(|| "unknown".to_string());
        let mut state = REMINDER_STATE.get_required(context)?;
        state.send_failures += 1;
        state.last_failure = Some(detail);
        REMINDER_STATE.set(context, state)?;
        // The count did not move, so the next try reuses the same gateway reference.
        Ok(StepDecision::go_to(
            &SendReminder,
            Cycle { delay_seconds: REMINDER_INTERVAL.as_secs(), ..cycle },
        ))
    }
}
