use std::{sync::LazyLock, time::Duration};

use chrono::{DateTime, NaiveDateTime, Utc};
use chrono_tz::Tz;
use dex_sdk::{
    Attribute, Context, Flow, HandlerResult, PersistenceSchema, RetryPolicy, Rpc, RpcList,
    RpcResult, Step, StepDecision, StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::sms::SmsGateway;

const REMINDER_INTERVAL: chrono::TimeDelta = chrono::TimeDelta::hours(72);
const RETRY_DELAY: Duration = Duration::from_secs(30);

pub static STATUS: LazyLock<Attribute<ReminderStatus>> =
    LazyLock::new(|| Attribute::new("reminder-status").writes_require_lock());

pub const END_REMINDERS: Rpc<EndReason, ReminderStatus> = Rpc::new("EndReminders");

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PrescriptionFill {
    pub phone_number: String,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndReason {
    Refilled,
    Stop,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ReminderStatus {
    pub chosen_time_unreadable: bool,
    pub first_reminder_at: Option<DateTime<Utc>>,
    pub next_reminder_at: Option<DateTime<Utc>>,
    pub reminders_sent: u64,
    pub end_reason: Option<EndReason>,
    pub unconfirmed_reminder: Option<u64>,
}

impl ReminderStatus {
    pub fn from_chosen_time(chosen_time: &str) -> Self {
        let first_reminder_at = parse_chosen_time(chosen_time);
        Self {
            chosen_time_unreadable: first_reminder_at.is_none(),
            first_reminder_at,
            next_reminder_at: first_reminder_at,
            reminders_sent: 0,
            end_reason: None,
            unconfirmed_reminder: None,
        }
    }
}

fn parse_chosen_time(chosen_time: &str) -> Option<DateTime<Utc>> {
    let mut parts = chosen_time.split_whitespace();
    let (date, time, zone) = (
        parts.next()?,
        parts.next()?,
        parts.next()?.parse::<Tz>().ok()?,
    );
    if parts.next().is_some() {
        return None;
    }
    let local = NaiveDateTime::parse_from_str(&format!("{date} {time}"), "%Y-%m-%d %H:%M").ok()?;
    local
        .and_local_timezone(zone)
        .single()
        .map(|time| time.to_utc())
}

pub struct PrescriptionReminderFlow {
    schedule: ScheduleReminder,
    send: SendReminder,
    retry: RetryReminder,
}

impl PrescriptionReminderFlow {
    pub fn new(gateway: SmsGateway) -> Self {
        let send = SendReminder { gateway };
        Self {
            schedule: ScheduleReminder { send: send.clone() },
            retry: RetryReminder { send: send.clone() },
            send,
        }
    }

    fn end(
        &self,
        context: &mut Context,
        reason: EndReason,
    ) -> HandlerResult<RpcResult<ReminderStatus>> {
        let mut status = STATUS.get_required(context)?;
        if status.end_reason.is_some() {
            return Ok(RpcResult::new(status));
        }
        status.end_reason = Some(reason);
        status.next_reminder_at = None;
        STATUS.set(context, status.clone())?;
        Ok(RpcResult::new(status)
            .cancel_step(&self.schedule)
            .cancel_step(&self.send)
            .cancel_step(&self.retry))
    }
}

impl Flow for PrescriptionReminderFlow {
    type StartInput = PrescriptionFill;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.schedule)
            .and(&self.send)
            .and(&self.retry)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&STATUS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function(
            END_REMINDERS
                .lock(STATUS.lock())
                .lock_wait(Duration::from_secs(20)),
            Self::end,
        )
    }
}

// dex:group group-id:reminders group-label:"Refill reminders"
// dex:explanation text:"Waits for the next due time and records the reminder number for dispatch."
struct ScheduleReminder {
    send: SendReminder,
}

impl Step for ScheduleReminder {
    type Input = PrescriptionFill;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(STATUS.lock())
    }

    fn wait_for(&self, context: &mut Context, _: Self::Input) -> HandlerResult<Wait> {
        let status = STATUS.get_required(context)?;
        let delay = status
            .next_reminder_at
            .and_then(|due| (due - Utc::now()).to_std().ok())
            .unwrap_or_default();
        if delay.is_zero() {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::until(
            Timer::by_duration(Duration::from_secs(
                delay.as_secs() + u64::from(delay.subsec_nanos() != 0),
            ))
            .with_id("reminder-due"),
        ))
    }

    fn execute(&self, context: &mut Context, fill: Self::Input) -> HandlerResult<StepDecision> {
        let mut status = STATUS.get_required(context)?;
        if status.end_reason.is_some() {
            return Ok(StepDecision::dead_end());
        }
        status.unconfirmed_reminder = Some(status.reminders_sent + 1);
        STATUS.set(context, status)?;
        Ok(StepDecision::go_to(&self.send, fill))
    }
}

// dex:group group-id:reminders group-label:"Refill reminders"
// dex:explanation text:"Submits one SMS under a stable reference and commits the confirmed count."
#[derive(Clone)]
struct SendReminder {
    gateway: SmsGateway,
}

impl Step for SendReminder {
    type Input = PrescriptionFill;

    fn options(&self) -> StepOptions<Self::Input> {
        // A subsequent attempt comes through a new Step execution and a fresh lock.
        StepOptions::new()
            .execute_lock(STATUS.lock())
            .execute_method_timeout(Duration::from_secs(12))
            .execute_retry(RetryPolicy::new().maximum_attempts(1))
            .on_execute_failure_proceed_to(&RetryReminder { send: self.clone() })
    }

    fn execute(&self, context: &mut Context, fill: Self::Input) -> HandlerResult<StepDecision> {
        let mut status = STATUS.get_required(context)?;
        if status.end_reason.is_some() || context.is_cancelled() {
            return Ok(StepDecision::dead_end());
        }
        let number = status.reminders_sent + 1;
        let digest = Sha256::digest(context.flow_id().as_bytes());
        let reference = format!("refill-{digest:x}-{number}");
        self.gateway.send(&reference, &fill.phone_number)?;

        status.reminders_sent = number;
        status.unconfirmed_reminder = None;
        status.next_reminder_at = Some(Utc::now() + REMINDER_INTERVAL);
        STATUS.set(context, status)?;
        Ok(StepDecision::go_to(
            &ScheduleReminder { send: self.clone() },
            fill,
        ))
    }
}

// dex:group group-id:reminders group-label:"Refill reminders"
// dex:explanation text:"Waits before a fresh attempt at the same reminder number."
struct RetryReminder {
    send: SendReminder,
}

impl Step for RetryReminder {
    type Input = PrescriptionFill;

    fn wait_for(&self, _: &mut Context, _: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(
            Timer::by_duration(RETRY_DELAY).with_id("delivery-retry"),
        ))
    }

    fn execute(&self, _: &mut Context, fill: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(&self.send, fill))
    }
}
