use std::sync::LazyLock;
use std::time::Duration;

use chrono::{DateTime, NaiveDateTime, TimeDelta, TimeZone, Utc};
use chrono_tz::Tz;
use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerResult, PersistenceSchema, RetryPolicy, Rpc, RpcList,
    RpcResult, Step, StepDecision, StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::sms::SmsGateway;

pub static STATUS: LazyLock<Attribute<ReminderStatus>> =
    LazyLock::new(|| Attribute::new("reminder-status"));
pub static PHONE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("reminder-phone"));
static ENDED: LazyLock<Channel<EndReason>> = LazyLock::new(|| Channel::new("reminders-ended"));

pub const RECORD_REFILL: Rpc<(), EndReason> = Rpc::new("RecordRefill");
pub const RECORD_STOP: Rpc<(), EndReason> = Rpc::new("RecordStop");

const REMINDER_INTERVAL: TimeDelta = TimeDelta::days(3);
const DELIVERY_RETRY_DELAY: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EndReason {
    Refilled,
    Stop,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct ReminderStatus {
    pub reminders_sent: u64,
    pub chosen_time_unreadable: bool,
    pub schedule_resolved: bool,
    pub next_reminder_at: Option<DateTime<Utc>>,
    pub ended_by: Option<EndReason>,
}

pub struct PrescriptionRefillReminders {
    resolve: ResolveReminderTime,
    await_due: AwaitReminder,
    send: SendReminder,
    retry: RetryReminder,
}

impl PrescriptionRefillReminders {
    pub fn new(gateway: Option<SmsGateway>) -> Self {
        Self {
            resolve: ResolveReminderTime,
            await_due: AwaitReminder,
            send: SendReminder { gateway },
            retry: RetryReminder,
        }
    }

    fn refill(&self, context: &mut Context) -> HandlerResult<RpcResult<EndReason>> {
        end_reminders(context, EndReason::Refilled)
    }

    fn stop(&self, context: &mut Context) -> HandlerResult<RpcResult<EndReason>> {
        end_reminders(context, EndReason::Stop)
    }
}

impl Flow for PrescriptionRefillReminders {
    type StartInput = String;

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATUS)
            .attribute(&PHONE)
            .channel(&ENDED)
    }

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.resolve)
            .and(&self.await_due)
            .and(&self.send)
            .and(&self.retry)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function_without_input(RECORD_REFILL.lock(STATUS.lock()), Self::refill)
            .function_without_input(RECORD_STOP.lock(STATUS.lock()), Self::stop)
    }
}

fn end_reminders(context: &mut Context, reason: EndReason) -> HandlerResult<RpcResult<EndReason>> {
    let mut status = STATUS.get_required(context)?;
    if let Some(existing) = status.ended_by {
        return Ok(RpcResult::new(existing));
    }
    status.ended_by = Some(reason);
    status.next_reminder_at = None;
    STATUS.set(context, status)?;
    ENDED.publish(context, reason)?;
    Ok(RpcResult::new(reason))
}

fn parse_local_time(text: &str) -> Option<DateTime<Utc>> {
    let (date_time, zone) = text.trim().rsplit_once(char::is_whitespace)?;
    let zone: Tz = zone.parse().ok()?;
    let date_time = NaiveDateTime::parse_from_str(date_time.trim_end(), "%Y-%m-%d %H:%M").ok()?;
    zone.from_local_datetime(&date_time)
        .single()
        .map(|time| time.to_utc())
}

// dex:group group-id:scheduling group-label:"Reminder schedule"
// dex:explanation text:"Resolves the selected local time or makes an unreadable time due immediately."
struct ResolveReminderTime;

impl Step for ResolveReminderTime {
    type Input = String;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(STATUS.lock())
    }

    fn execute(&self, context: &mut Context, text: String) -> HandlerResult<StepDecision> {
        let chosen_time = parse_local_time(&text);
        let mut status = STATUS.get_required(context)?;
        status.chosen_time_unreadable = chosen_time.is_none();
        status.schedule_resolved = true;
        if status.ended_by.is_some() {
            STATUS.set(context, status.clone())?;
            return Ok(StepDecision::graceful_complete(status));
        }
        let now = Utc::now();
        let due = chosen_time.unwrap_or(now).max(now);
        status.next_reminder_at = Some(due);
        STATUS.set(context, status)?;
        Ok(StepDecision::go_to(&AwaitReminder, ()))
    }
}

// dex:group group-id:scheduling group-label:"Reminder schedule"
// dex:explanation text:"Waits for the next reminder time or an action ending reminders."
struct AwaitReminder;

impl Step for AwaitReminder {
    type Input = ();

    fn wait_for(&self, context: &mut Context, _: ()) -> HandlerResult<Wait> {
        let Some(due) = STATUS.get_required(context)?.next_reminder_at else {
            return Ok(Wait::skip_immediately());
        };
        let Ok(delay) = (due - Utc::now()).to_std() else {
            return Ok(Wait::skip_immediately());
        };
        let seconds = delay.as_secs() + u64::from(delay.subsec_nanos() != 0);
        Ok(Wait::any_of([
            Timer::by_duration(Duration::from_secs(seconds)).with_id("reminder-due"),
            ENDED.for_one(),
        ]))
    }

    fn execute(&self, context: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let status = STATUS.get_required(context)?;
        if status.ended_by.is_some() {
            return Ok(StepDecision::graceful_complete(status));
        }
        Ok(StepDecision::go_to(&SendReminder { gateway: None }, ()))
    }
}

// dex:group group-id:delivery group-label:"SMS delivery"
// dex:explanation text:"Sends one reminder with a stable gateway reference and records its confirmation."
struct SendReminder {
    gateway: Option<SmsGateway>,
}

impl Step for SendReminder {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_lock(STATUS.lock())
            .execute_method_timeout(Duration::from_secs(20))
            .execute_retry(RetryPolicy::new().maximum_attempts(2))
            .on_execute_failure_proceed_to(&RetryReminder)
    }

    fn execute(&self, context: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let mut status = STATUS.get_required(context)?;
        // Lock acquisition and the snapshot are atomic. A stop that committed before
        // this dispatch is visible here, even when the timer already won.
        if status.ended_by.is_some() {
            return Ok(StepDecision::graceful_complete(status));
        }
        let phone = PHONE.get_required(context)?;
        let ordinal = status.reminders_sent + 1;
        let fill_hash = Sha256::digest(context.flow_id().as_bytes());
        let reference = format!("refill-{fill_hash:x}-{ordinal}");
        let gateway = self.gateway.as_ref().ok_or_else(|| {
            dex_sdk::HandlerError::new("MissingGateway", "set DEX_TEST_SERVICES_URL on the Worker")
        })?;
        if context.is_cancelled() {
            return Ok(StepDecision::dead_end());
        }
        gateway.send(&reference, &phone)?;
        status.reminders_sent = ordinal;
        status.next_reminder_at = Some(Utc::now() + REMINDER_INTERVAL);
        STATUS.set(context, status)?;
        Ok(StepDecision::go_to(&AwaitReminder, ()))
    }
}

// dex:group group-id:delivery group-label:"SMS delivery"
// dex:explanation text:"Waits before retrying an unconfirmed send and wakes if reminders end."
struct RetryReminder;

impl Step for RetryReminder {
    type Input = ();

    fn wait_for(&self, _: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            Timer::by_duration(DELIVERY_RETRY_DELAY).with_id("delivery-retry"),
            ENDED.for_one(),
        ]))
    }

    fn execute(&self, context: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let status = STATUS.get_required(context)?;
        if status.ended_by.is_some() {
            return Ok(StepDecision::graceful_complete(status));
        }
        Ok(StepDecision::go_to(&SendReminder { gateway: None }, ()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_iana_zone_in_winter_and_summer() {
        assert_eq!(
            parse_local_time("2026-12-01 09:00 Europe/Berlin"),
            Utc.with_ymd_and_hms(2026, 12, 1, 8, 0, 0).single()
        );
        assert_eq!(
            parse_local_time("2026-07-01 09:00 Europe/Berlin"),
            Utc.with_ymd_and_hms(2026, 7, 1, 7, 0, 0).single()
        );
    }

    #[test]
    fn rejects_invalid_and_non_unique_local_times() {
        for input in [
            "",
            "2026-12-01 09:00",
            "2026-02-30 09:00 Europe/Berlin",
            "2026-12-01 09:00 Wrong/Zone",
            "2026-03-29 02:30 Europe/Berlin",
            "2026-10-25 02:30 Europe/Berlin",
        ] {
            assert!(parse_local_time(input).is_none(), "{input}");
        }
    }
}
