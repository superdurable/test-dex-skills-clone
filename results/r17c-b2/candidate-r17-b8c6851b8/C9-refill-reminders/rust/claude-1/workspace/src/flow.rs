//! Prescription refill reminder Flow: one Flow per prescription.
use std::str::FromStr;
use std::sync::LazyLock;
use std::time::Duration;

use chrono::{Duration as ChronoDuration, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};
use chrono_tz::Tz;
use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, RetryPolicy,
    Rpc, RpcList, RpcResult, Step, StepDecision, StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

pub const REMINDER_INTERVAL_DAYS: i64 = 3;
const ANCHOR_FORMAT: &str = "%Y-%m-%dT%H:%M:%S";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PrescriptionInput {
    pub prescription_id: String,
    pub phone_number: String,
    /// Text as entered by the pharmacy, e.g. "2026-12-01 09:00 Europe/Berlin".
    pub first_reminder: String,
    #[serde(default)]
    pub message_text: Option<String>,
}

/// One scheduled reminder. Due time = anchor (local wall time in `tz`) + 3 * occurrence calendar days.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ReminderInput {
    pub occurrence: i64,
    pub anchor: String,
    pub tz: Option<String>,
    pub phone_number: String,
    pub message_text: String,
}

pub static END_REASON: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("end-reason"));
pub static STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("status"));
pub static SENT_COUNT: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("sent-count"));
pub static FAILED_COUNT: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("failed-count"));
pub static TIME_UNREADABLE: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("time-unreadable"));
pub static CHOSEN_TIME_TEXT: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("chosen-time-text"));
pub static NEXT_REMINDER_AT: LazyLock<Attribute<i64>> =
    LazyLock::new(|| Attribute::new("next-reminder-at"));
pub static LAST_SENT_AT: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("last-sent-at"));
/// Wakes the waiting Step when a refill or STOP arrives.
pub static END_SIGNAL: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("end-signal"));

pub const MARK_REFILLED: Rpc<(), String> = Rpc::new("MarkPrescriptionRefilled");
pub const RECORD_STOP_REPLY: Rpc<(), String> = Rpc::new("RecordStopReply");

pub const REASON_REFILLED: &str = "refilled";
pub const REASON_STOPPED: &str = "stopped";

// ---------- time helpers ----------

fn resolve_local(tz: Tz, naive: NaiveDateTime) -> Option<i64> {
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(t) => Some(t.timestamp()),
        LocalResult::Ambiguous(a, _) => Some(a.timestamp()),
        LocalResult::None => match tz.from_local_datetime(&(naive + ChronoDuration::hours(1))) {
            LocalResult::Single(t) => Some(t.timestamp()),
            LocalResult::Ambiguous(a, _) => Some(a.timestamp()),
            LocalResult::None => None,
        },
    }
}

/// Parses "YYYY-MM-DD HH:MM[:SS] Zone/Name". None when unreadable.
pub fn parse_chosen_time(text: &str) -> Option<(NaiveDateTime, Tz)> {
    let parts: Vec<&str> = text.split_whitespace().collect();
    if parts.len() != 3 {
        return None;
    }
    let date = NaiveDate::parse_from_str(parts[0], "%Y-%m-%d").ok()?;
    let time = NaiveTime::parse_from_str(parts[1], "%H:%M:%S")
        .or_else(|_| NaiveTime::parse_from_str(parts[1], "%H:%M"))
        .ok()?;
    let tz = Tz::from_str(parts[2]).ok()?;
    let naive = date.and_time(time);
    resolve_local(tz, naive)?;
    Some((naive, tz))
}

pub fn due_secs(input: &ReminderInput) -> HandlerResult<i64> {
    let anchor = NaiveDateTime::parse_from_str(&input.anchor, ANCHOR_FORMAT)
        .map_err(HandlerError::from_error)?;
    let naive = anchor + ChronoDuration::days(REMINDER_INTERVAL_DAYS * input.occurrence);
    match &input.tz {
        Some(name) => {
            let tz = Tz::from_str(name).map_err(|e| HandlerError::new("BadZone", e.to_string()))?;
            resolve_local(tz, naive)
                .ok_or_else(|| HandlerError::new("BadLocalTime", "local time does not exist"))
        }
        None => Ok(naive.and_utc().timestamp()),
    }
}

fn now_secs() -> i64 {
    Utc::now().timestamp()
}

// ---------- Flow ----------

#[derive(Default)]
pub struct PrescriptionReminderFlow {
    plan_first_reminder: PlanFirstReminder,
    await_reminder_time: AwaitReminderTime,
    send_reminder: SendReminder,
    skip_failed_reminder: SkipFailedReminder,
}

impl Flow for PrescriptionReminderFlow {
    type StartInput = PrescriptionInput;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.plan_first_reminder)
            .and(&self.await_reminder_time)
            .and(&self.send_reminder)
            .and(&self.skip_failed_reminder)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&END_REASON)
            .attribute(&STATUS)
            .attribute(&SENT_COUNT)
            .attribute(&FAILED_COUNT)
            .attribute(&TIME_UNREADABLE)
            .attribute(&CHOSEN_TIME_TEXT)
            .attribute(&NEXT_REMINDER_AT)
            .attribute(&LAST_SENT_AT)
            .channel(&END_SIGNAL)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function_without_input(MARK_REFILLED.lock(END_REASON.lock()), Self::mark_refilled)
            .function_without_input(RECORD_STOP_REPLY.lock(END_REASON.lock()), Self::record_stop)
    }
}

impl PrescriptionReminderFlow {
    fn end(context: &mut Context, reason: &str) -> HandlerResult<RpcResult<String>> {
        // First ending wins, so the pharmacist sees the one that really ended the reminders.
        if let Some(existing) = END_REASON.get(context)? {
            return Ok(RpcResult::new(existing));
        }
        END_REASON.set(context, reason.to_string())?;
        STATUS.set(context, format!("ending ({reason})"))?;
        END_SIGNAL.publish(context, reason.to_string())?;
        Ok(RpcResult::new(reason.to_string()))
    }
    fn mark_refilled(&self, context: &mut Context) -> HandlerResult<RpcResult<String>> {
        Self::end(context, REASON_REFILLED)
    }
    fn record_stop(&self, context: &mut Context) -> HandlerResult<RpcResult<String>> {
        Self::end(context, REASON_STOPPED)
    }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Reads the chosen first reminder time, or falls back to sending right away when it is unreadable."
#[derive(Default)]
struct PlanFirstReminder;

impl Step for PlanFirstReminder {
    type Input = PrescriptionInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let now = now_secs();
        let (anchor, tz_name, unreadable) = match parse_chosen_time(&input.first_reminder) {
            Some((naive, tz)) => {
                let due = resolve_local(tz, naive).unwrap_or(now);
                if due > now {
                    (naive, Some(tz.name().to_string()), false)
                } else {
                    // Chosen time already passed: send right away, then every 3 days.
                    let local = Utc::now().with_timezone(&tz).naive_local();
                    (local, Some(tz.name().to_string()), false)
                }
            }
            None => (Utc::now().naive_utc(), None, true),
        };
        let anchor = anchor.with_nanosecond_zero();
        CHOSEN_TIME_TEXT.set(context, input.first_reminder.clone())?;
        TIME_UNREADABLE.set(context, unreadable)?;
        SENT_COUNT.set(context, 0)?;
        FAILED_COUNT.set(context, 0)?;
        STATUS.set(context, "scheduled".to_string())?;
        let reminder = ReminderInput {
            occurrence: 0,
            anchor: anchor.format(ANCHOR_FORMAT).to_string(),
            tz: tz_name,
            phone_number: input.phone_number,
            message_text: input.message_text.unwrap_or_else(|| {
                format!(
                    "Reminder: it is time to refill your prescription {}.",
                    input.prescription_id
                )
            }),
        };
        Ok(StepDecision::go_to(&AwaitReminderTime, reminder))
    }
}

trait NanoZero {
    fn with_nanosecond_zero(self) -> Self;
}
impl NanoZero for NaiveDateTime {
    fn with_nanosecond_zero(self) -> Self {
        use chrono::Timelike;
        self.with_nanosecond(0).unwrap_or(self)
    }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Waits for the next reminder time, and checks whether a refill or STOP ended the reminders."
#[derive(Default)]
struct AwaitReminderTime;

impl Step for AwaitReminderTime {
    type Input = ReminderInput;

    fn options(&self) -> StepOptions<Self::Input> {
        // Shares the lock with the refill and STOP RPCs: once this commits, a later
        // end request can no longer stop this reminder (it is already being sent).
        StepOptions::new().execute_lock(END_REASON.lock())
    }

    fn wait_for(&self, context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        let due = due_secs(&input)?;
        NEXT_REMINDER_AT.set(context, due)?;
        let delay = due - now_secs();
        if delay <= 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([
            END_SIGNAL.for_one(),
            Timer::by_duration(Duration::from_secs(delay as u64)),
        ]))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        if let Some(reason) = END_REASON.get(context)? {
            STATUS.set(context, format!("ended ({reason})"))?;
            return Ok(StepDecision::graceful_complete(reason));
        }
        // Woken early without an end reason cannot happen; if the timer has not fired, wait again.
        if due_secs(&input)? > now_secs() + 1 && !context.has_any_timer_fired() {
            return Ok(StepDecision::go_to(&AwaitReminderTime, input));
        }
        Ok(StepDecision::go_to(&SendReminder, input))
    }
}

fn gateway_url() -> String {
    std::env::var("DEX_TEST_SERVICES_URL").unwrap_or_else(|_| "http://127.0.0.1:51274".to_string())
}

fn next_reminder(input: &ReminderInput) -> ReminderInput {
    ReminderInput { occurrence: input.occurrence + 1, ..input.clone() }
}

// dex:group group-id:send group-label:"Send"
// dex:explanation text:"Sends one reminder text with a fixed reference so the gateway drops repeats, then counts it."
#[derive(Default)]
struct SendReminder;

impl Step for SendReminder {
    type Input = ReminderInput;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(30))
            .execute_retry(RetryPolicy::new().initial_interval(Duration::from_secs(1)).maximum_interval(Duration::from_secs(30)).total_duration(Duration::from_secs(2 * 3600)))
            .on_execute_failure_proceed_to(&SkipFailedReminder)
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        // Same reference on every attempt of this reminder, so the gateway sends it once.
        let reference = format!("{}-reminder-{}", context.flow_id(), input.occurrence);
        let response = ureq::post(&format!("{}/sms/messages", gateway_url()))
            .timeout(Duration::from_secs(15))
            .send_json(serde_json::json!({
                "reference": reference,
                "phone_number": input.phone_number,
                "text": input.message_text,
                "tag": reference,
            }));
        match response {
            Ok(_) => {}
            Err(error) => return Err(HandlerError::new("SmsGatewayError", error.to_string())),
        }
        let sent = SENT_COUNT.get(context)?.unwrap_or(0) + 1;
        SENT_COUNT.set(context, sent)?;
        LAST_SENT_AT.set(context, now_secs())?;
        Ok(StepDecision::go_to(&AwaitReminderTime, next_reminder(&input)))
    }
}

// dex:group group-id:send group-label:"Send"
// dex:explanation text:"Records a reminder that could not be sent and carries on with the next one."
#[derive(Default)]
struct SkipFailedReminder;

impl Step for SkipFailedReminder {
    type Input = ReminderInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let failed = FAILED_COUNT.get(context)?.unwrap_or(0) + 1;
        FAILED_COUNT.set(context, failed)?;
        Ok(StepDecision::go_to(&AwaitReminderTime, next_reminder(&input)))
    }
}
