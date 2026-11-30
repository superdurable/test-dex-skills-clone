use std::cmp;
use std::sync::LazyLock;
use std::time::Duration;

use chrono::{DateTime, NaiveDateTime, TimeDelta, Utc};
use chrono_tz::Tz;
use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, Rpc,
    RpcList, RpcResult, Step, StepDecision, StepDurability, StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::sms::{SendOutcome, SmsGateway};

const REMINDER_INTERVAL: TimeDelta = TimeDelta::hours(72);
const MAX_TIMER_SECONDS: u64 = 365 * 24 * 60 * 60;

pub static SCHEDULE: LazyLock<Attribute<ReminderSchedule>> =
    LazyLock::new(|| Attribute::new("reminder-schedule"));
pub static END_REASON: LazyLock<Attribute<EndReason>> =
    LazyLock::new(|| Attribute::new("end-reason"));
static END_REQUESTED: LazyLock<Channel<EndReason>> =
    LazyLock::new(|| Channel::new("end-requested"));

// The worker and controller share the same typed RPC definition.
pub const END_REMINDERS: Rpc<EndReason, EndReason> = Rpc::new("EndReminders");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FilledPrescription {
    pub phone_number: String,
    pub first_reminder_local: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EndReason {
    Refilled,
    Stop,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ReminderSchedule {
    pub chosen_time_unreadable: bool,
    pub reminders_sent: u64,
    pub next_reminder_at: DateTime<Utc>,
    pub delivery_confirmation_pending: bool,
}

pub struct PrescriptionReminders {
    schedule_first: ScheduleFirstReminder,
    remind: SendRefillReminder,
}

impl PrescriptionReminders {
    pub fn new(gateway: Option<SmsGateway>) -> Self {
        Self {
            schedule_first: ScheduleFirstReminder,
            remind: SendRefillReminder { gateway },
        }
    }

    fn end_reminders(
        &self,
        context: &mut Context,
        reason: EndReason,
    ) -> HandlerResult<RpcResult<EndReason>> {
        if let Some(recorded) = END_REASON.get(context)? {
            return Ok(RpcResult::new(recorded));
        }
        END_REASON.set(context, reason)?;
        END_REQUESTED.publish(context, reason)?;
        Ok(RpcResult::new(reason))
    }
}

impl Flow for PrescriptionReminders {
    type StartInput = FilledPrescription;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.schedule_first).and(&self.remind)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&SCHEDULE)
            .attribute(&END_REASON)
            .channel(&END_REQUESTED)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function(END_REMINDERS.lock(END_REASON.lock()), Self::end_reminders)
    }
}

// dex:group group-id:schedule group-label:"Schedule reminder"
// dex:explanation text:"Resolves the local reminder time or makes the first reminder due immediately."
struct ScheduleFirstReminder;

impl Step for ScheduleFirstReminder {
    type Input = FilledPrescription;

    fn execute(&self, context: &mut Context, fill: Self::Input) -> HandlerResult<StepDecision> {
        let chosen = parse_local_time(&fill.first_reminder_local);
        let started = DateTime::<Utc>::from(context.flow_started_at());
        let first_due = chosen.map_or(started, |date| cmp::max(date, started));
        SCHEDULE.set(
            context,
            ReminderSchedule {
                chosen_time_unreadable: chosen.is_none(),
                reminders_sent: 0,
                next_reminder_at: first_due,
                delivery_confirmation_pending: false,
            },
        )?;
        Ok(StepDecision::go_to(
            &SendRefillReminder { gateway: None },
            ReminderWake {
                phone_number: fill.phone_number,
                wake_at: first_due,
                retry_delay_secs: 1,
            },
        ))
    }
}

fn parse_local_time(value: &str) -> Option<DateTime<Utc>> {
    let mut fields = value.split_whitespace();
    let date = fields.next()?;
    let time = fields.next()?;
    let zone: Tz = fields.next()?.parse().ok()?;
    if fields.next().is_some() {
        return None;
    }
    let local = NaiveDateTime::parse_from_str(&format!("{date} {time}"), "%Y-%m-%d %H:%M").ok()?;
    local
        .and_local_timezone(zone)
        .single()
        .map(|dt| dt.to_utc())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct ReminderWake {
    phone_number: String,
    wake_at: DateTime<Utc>,
    retry_delay_secs: u64,
}

// dex:group group-id:reminders group-label:"Refill reminders"
// dex:explanation text:"Waits for the next reminder or an end request and submits each due SMS."
struct SendRefillReminder {
    gateway: Option<SmsGateway>,
}

impl Step for SendRefillReminder {
    type Input = ReminderWake;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_lock(END_REASON.lock())
            .execute_method_timeout(Duration::from_secs(20))
            .execute_durability(StepDurability::Sync)
    }

    fn wait_for(&self, context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        let remaining = (input.wake_at - Utc::now()).to_std().unwrap_or_default();
        let seconds = remaining.as_secs() + u64::from(remaining.subsec_nanos() > 0);
        // Dex bounds timer durations. Long dates are still valid and can be
        // reached by rearming the wait until the final leg.
        context.set_step_execution_local("intermediate-timer", seconds > MAX_TIMER_SECONDS)?;
        Ok(Wait::any_of([
            Timer::by_duration(Duration::from_secs(seconds.min(MAX_TIMER_SECONDS)))
                .with_id("reminder-due"),
            END_REQUESTED.for_one().with_id("end-requested"),
        ]))
    }

    fn execute(
        &self,
        context: &mut Context,
        mut input: Self::Input,
    ) -> HandlerResult<StepDecision> {
        // The reason also covers an end RPC committed after the timer fired
        // but before this Execute acquired the lock.
        if END_REASON.get(context)?.is_some() || !context.has_any_timer_fired() {
            return Ok(StepDecision::dead_end());
        }
        if context.step_execution_local::<bool>("intermediate-timer")? {
            return Ok(StepDecision::go_to(
                &SendRefillReminder { gateway: None },
                input,
            ));
        }

        let mut schedule = SCHEDULE
            .get(context)?
            .ok_or_else(|| HandlerError::new("MissingSchedule", "reminder schedule is absent"))?;
        let occurrence = schedule.reminders_sent + 1;
        let reference = sms_reference(context.flow_id(), occurrence);
        let gateway = self
            .gateway
            .as_ref()
            .ok_or_else(|| HandlerError::new("MissingGateway", "worker gateway is absent"))?;

        if context.is_cancelled() {
            return Ok(StepDecision::dead_end());
        }
        let attempted_at = Utc::now();
        let outcome = gateway.send(&input.phone_number, &reference, || context.is_cancelled());
        match outcome {
            SendOutcome::Accepted => {
                schedule.reminders_sent = occurrence;
                schedule.delivery_confirmation_pending = false;
                schedule.next_reminder_at = attempted_at + REMINDER_INTERVAL;
                input.wake_at = schedule.next_reminder_at;
                input.retry_delay_secs = 1;
            }
            SendOutcome::Unconfirmed => {
                schedule.delivery_confirmation_pending = true;
                input.wake_at = Utc::now() + TimeDelta::seconds(input.retry_delay_secs as i64);
                input.retry_delay_secs = (input.retry_delay_secs * 2).min(60);
            }
        }
        SCHEDULE.set(context, schedule)?;
        Ok(StepDecision::go_to(
            &SendRefillReminder { gateway: None },
            input,
        ))
    }
}

pub fn sms_reference(flow_id: &str, occurrence: u64) -> String {
    let digest = Sha256::digest(flow_id.as_bytes());
    format!("refill-{digest:x}-{occurrence}")
}
