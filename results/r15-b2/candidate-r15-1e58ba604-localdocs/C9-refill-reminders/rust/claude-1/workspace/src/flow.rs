//! The prescription refill reminder Flow.
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dex_sdk::*;
use serde::{Deserialize, Serialize};

use crate::schedule::{parse_first_reminder, REMINDER_INTERVAL_SECS};

pub const REASON_REFILLED: &str = "refilled";
pub const REASON_STOP: &str = "stop";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ReminderRequest {
    pub prescription_id: String,
    pub phone_number: String,
    /// Text such as "2026-12-01 09:00 Europe/Berlin".
    pub first_reminder_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Occurrence {
    /// 1-based reminder number.
    pub seq: i64,
    /// Unix seconds when this reminder is due.
    pub due: i64,
    pub phone_number: String,
}

/// Why reminders ended: "refilled" or "stop". First one wins.
pub static ENDED_BY: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("ended-by"));
pub static SENT_COUNT: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("sent-count"));
pub static FAILED_COUNT: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("failed-count"));
/// "scheduled" or "unreadable".
pub static TIME_STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("time-status"));
pub static TIME_NOTE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("time-note"));
pub static NEXT_DUE: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("next-due"));
pub static LAST_MESSAGE_ID: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("last-message-id"));
/// "waiting", "ended".
pub static PHASE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("phase"));
/// Wakes the waiting Step when reminders are ended.
pub static END_SIGNAL: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("end-signal"));

pub const END_REMINDERS: Rpc<String, String> = Rpc::new("EndReminders");

fn now_secs() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

pub struct ReminderFlow {
    schedule: ScheduleFirstReminder,
    wait: AwaitReminderTime,
    send: SendReminder,
    failed: RecordSendFailure,
}

impl ReminderFlow {
    /// `client` is used by the Send step to check for an end request before each attempt.
    pub fn new(client: Option<Arc<Client>>, gateway_url: String) -> Self {
        Self {
            schedule: ScheduleFirstReminder,
            wait: AwaitReminderTime,
            send: SendReminder { client, gateway_url },
            failed: RecordSendFailure,
        }
    }

    fn end_reminders(&self, context: &mut Context, reason: String) -> HandlerResult<RpcResult<String>> {
        if reason != REASON_REFILLED && reason != REASON_STOP {
            return Err(HandlerError::new("InvalidReason", format!("unknown reason {reason}")));
        }
        let effective = match ENDED_BY.get(context)? {
            Some(existing) => existing,
            None => {
                ENDED_BY.set(context, reason.clone())?;
                END_SIGNAL.publish(context, reason.clone())?;
                reason
            }
        };
        Ok(RpcResult::new(effective))
    }
}

impl Flow for ReminderFlow {
    type StartInput = ReminderRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.schedule)
            .and(&self.wait)
            .and(&self.send)
            .and(&self.failed)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ENDED_BY)
            .attribute(&SENT_COUNT)
            .attribute(&FAILED_COUNT)
            .attribute(&TIME_STATUS)
            .attribute(&TIME_NOTE)
            .attribute(&NEXT_DUE)
            .attribute(&LAST_MESSAGE_ID)
            .attribute(&PHASE)
            .channel(&END_SIGNAL)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function(END_REMINDERS.lock(ENDED_BY.lock()), Self::end_reminders)
    }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Reads the chosen first reminder time, or falls back to sending now."
#[derive(Default)]
struct ScheduleFirstReminder;

impl Step for ScheduleFirstReminder {
    type Input = ReminderRequest;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let due = match parse_first_reminder(&input.first_reminder_at) {
            Ok(due) => {
                TIME_STATUS.set(context, "scheduled".to_string())?;
                due
            }
            Err(reason) => {
                TIME_STATUS.set(context, "unreadable".to_string())?;
                TIME_NOTE.set(context, format!("'{}': {}", input.first_reminder_at, reason))?;
                // Send right away; later reminders follow every 3 days from then.
                // The first attempt time is stable across retries.
                context
                    .first_attempt_at()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or_else(|_| now_secs())
            }
        };
        SENT_COUNT.set(context, 0)?;
        PHASE.set(context, "waiting".to_string())?;
        NEXT_DUE.set(context, due)?;
        Ok(StepDecision::go_to(
            &AwaitReminderTime,
            Occurrence { seq: 1, due, phone_number: input.phone_number },
        ))
    }
}

// dex:group group-id:wait group-label:"Wait"
// dex:explanation text:"Waits until the reminder is due or reminders are ended, then decides whether to send."
#[derive(Default)]
struct AwaitReminderTime;

impl Step for AwaitReminderTime {
    type Input = Occurrence;

    fn options(&self) -> StepOptions<Self::Input> {
        // The decision shares a lock with the end RPC so no end request is missed.
        StepOptions::new().execute_lock(ENDED_BY.lock())
    }

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        let remaining = input.due - now_secs();
        if remaining <= 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([
            Timer::by_duration(Duration::from_secs(remaining as u64)),
            END_SIGNAL.for_one(),
        ]))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        if let Some(reason) = ENDED_BY.get(context)? {
            PHASE.set(context, "ended".to_string())?;
            return Ok(StepDecision::graceful_complete(reason));
        }
        if input.due - now_secs() > 0 && !context.has_any_timer_fired() {
            // Woken without anything to do; wait again.
            return Ok(StepDecision::go_to(&AwaitReminderTime, input));
        }
        Ok(StepDecision::go_to(&SendReminder::marker(), input))
    }
}

// dex:group group-id:send group-label:"Send"
// dex:explanation text:"Sends one reminder text with a stable reference and counts it."
struct SendReminder {
    client: Option<Arc<Client>>,
    gateway_url: String,
}

impl SendReminder {
    fn marker() -> Self {
        Self { client: None, gateway_url: String::new() }
    }
}

impl Step for SendReminder {
    type Input = Occurrence;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(30))
            .heartbeat_timeout(Duration::from_secs(30))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .maximum_interval(Duration::from_secs(60))
                    .total_duration(Duration::from_secs(3600)),
            )
            .on_execute_failure_proceed_to(&RecordSendFailure)
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        // Check the latest committed state on every attempt, so a retry never sends
        // after reminders ended.
        if let Some(client) = &self.client {
            let (ended,) = client
                .get_attributes(context.flow_id(), (&ENDED_BY,))
                .map_err(HandlerError::from_error)?;
            if let Some(reason) = ended {
                PHASE.set(context, "ended".to_string())?;
                return Ok(StepDecision::graceful_complete(reason));
            }
        }
        let reference = format!("{}:{}:reminder-{}", context.flow_id(), context.run_id(), input.seq);
        let body = serde_json::json!({
            "reference": reference,
            "phone_number": input.phone_number,
            "text": format!(
                "Reminder: your prescription {} is due for a refill.",
                context.flow_id()
            ),
            "tag": format!("{}#{}", context.flow_id(), input.seq),
        });
        let response = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(20))
            .build()
            .post(&format!("{}/sms/messages", self.gateway_url))
            .send_json(body)
            .map_err(|e| HandlerError::new("SmsGatewayError", e.to_string()))?;
        let value: serde_json::Value = response
            .into_json()
            .map_err(|e| HandlerError::new("SmsGatewayBadResponse", e.to_string()))?;
        if let Some(id) = value.get("message_id").and_then(|v| v.as_str()) {
            LAST_MESSAGE_ID.set(context, id.to_string())?;
        }
        let sent = SENT_COUNT.get(context)?.unwrap_or(0) + 1;
        SENT_COUNT.set(context, sent)?;
        let next = Occurrence {
            seq: input.seq + 1,
            due: input.due + REMINDER_INTERVAL_SECS,
            phone_number: input.phone_number,
        };
        NEXT_DUE.set(context, next.due)?;
        Ok(StepDecision::go_to(&AwaitReminderTime, next))
    }
}

// dex:group group-id:send group-label:"Send"
// dex:explanation text:"Records a reminder that could not be sent and carries on with the next one."
#[derive(Default)]
struct RecordSendFailure;

impl Step for RecordSendFailure {
    type Input = Occurrence;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let failed = FAILED_COUNT.get(context)?.unwrap_or(0) + 1;
        FAILED_COUNT.set(context, failed)?;
        let detail = context
            .recovery_error()
            .map(|e| format!("{}: {}", e.error_type(), e.detail()))
            .unwrap_or_default();
        context.record_event("reminder-send-failed", format!("#{}: {detail}", input.seq))?;
        let next = Occurrence {
            seq: input.seq + 1,
            due: input.due + REMINDER_INTERVAL_SECS,
            phone_number: input.phone_number,
        };
        NEXT_DUE.set(context, next.due)?;
        Ok(StepDecision::go_to(&AwaitReminderTime, next))
    }
}
