//! Prescription refill reminder Flow.
//!
//! One Flow per prescription (Flow ID `rx-<prescription id>`).
//! Schedule -> (WaitReminder -> DecideReminder -> SendReminder)* until ended.
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::{LocalResult, NaiveDateTime, TimeZone};
use dex_sdk::*;
use serde::{Deserialize, Serialize};

pub const INTERVAL_SECS: i64 = 3 * 24 * 3600;
pub const REASON_REFILLED: &str = "refilled";
pub const REASON_STOP_REPLY: &str = "patient-replied-stop";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PrescriptionRequest {
    pub prescription_id: String,
    pub phone_number: String,
    /// Text as entered by the pharmacy, e.g. "2026-12-01 09:00 Europe/Berlin".
    pub first_reminder_text: String,
}

/// Input of the reminder loop Steps: occurrence number and the absolute due time.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Occurrence {
    pub number: i64,
    pub anchor_epoch: i64,
}

impl Occurrence {
    fn due(&self) -> i64 {
        self.anchor_epoch + self.number * INTERVAL_SECS
    }
    fn next(&self) -> Occurrence {
        Occurrence { number: self.number + 1, anchor_epoch: self.anchor_epoch }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct ReminderState {
    pub prescription_id: String,
    /// "active" or "ended"
    pub status: String,
    /// "refilled" or "patient-replied-stop" once ended
    pub ended_by: Option<String>,
    pub reminders_sent: i64,
    pub reminders_failed: i64,
    pub chosen_time_text: String,
    pub chosen_time_unreadable: bool,
    pub first_reminder_epoch: i64,
    pub next_reminder_epoch: Option<i64>,
    pub last_message_id: Option<String>,
}

pub static PRESCRIPTION_ID: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("prescription-id"));
pub static PHONE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("phone-number"));
pub static CHOSEN_TEXT: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("chosen-time-text"));
pub static UNREADABLE: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("chosen-time-unreadable"));
pub static FIRST_EPOCH: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("first-reminder-epoch"));
pub static NEXT_EPOCH: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("next-reminder-epoch"));
pub static SENT: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("reminders-sent"));
pub static FAILED: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("reminders-failed"));
pub static LAST_MESSAGE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("last-message-id"));
/// Why reminders ended. Written once, under a lock shared by the end RPC and DecideReminder.
pub static ENDED_BY: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("ended-by"));
pub static STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("status"));
/// Wakes the waiting Step when reminders end.
pub static END_SIGNAL: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("end-signal"));

pub const END_REMINDERS: Rpc<String, String> = Rpc::new("EndReminders");
pub const GET_REMINDER_STATE: Rpc<(), ReminderState> = Rpc::new("GetReminderState");

fn now_epoch() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// Parse "YYYY-MM-DD HH:MM[:SS] <IANA zone>". None when unreadable (bad format, unknown zone,
/// nonexistent local time in a DST gap). An ambiguous local time takes the earlier instant.
pub fn parse_local_time(text: &str) -> Option<i64> {
    let mut parts = text.split_whitespace();
    let date = parts.next()?;
    let time = parts.next()?;
    let zone = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let tz: chrono_tz::Tz = zone.parse().ok()?;
    let joined = format!("{date} {time}");
    let naive = NaiveDateTime::parse_from_str(&joined, "%Y-%m-%d %H:%M")
        .or_else(|_| NaiveDateTime::parse_from_str(&joined, "%Y-%m-%d %H:%M:%S"))
        .ok()?;
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(t) => Some(t.timestamp()),
        LocalResult::Ambiguous(a, b) => Some(a.timestamp().min(b.timestamp())),
        LocalResult::None => None,
    }
}

#[derive(Default)]
pub struct PrescriptionReminderFlow {
    schedule_reminders: ScheduleReminders,
    wait_reminder: WaitReminder,
    decide_reminder: DecideReminder,
    send_reminder: SendReminder,
    skip_failed_reminder: SkipFailedReminder,
}

impl Flow for PrescriptionReminderFlow {
    type StartInput = PrescriptionRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.schedule_reminders)
            .and(&self.wait_reminder)
            .and(&self.decide_reminder)
            .and(&self.send_reminder)
            .and(&self.skip_failed_reminder)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&PRESCRIPTION_ID)
            .attribute(&PHONE)
            .attribute(&CHOSEN_TEXT)
            .attribute(&UNREADABLE)
            .attribute(&FIRST_EPOCH)
            .attribute(&NEXT_EPOCH)
            .attribute(&SENT)
            .attribute(&FAILED)
            .attribute(&LAST_MESSAGE)
            .attribute(&ENDED_BY)
            .attribute(&STATUS)
            .channel(&END_SIGNAL)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(END_REMINDERS.lock(ENDED_BY.lock()), Self::end_reminders)
            .function_without_input(GET_REMINDER_STATE, Self::get_reminder_state)
    }
}

impl PrescriptionReminderFlow {
    /// Refill or STOP reply. The first reason recorded wins; returns the effective reason.
    fn end_reminders(&self, context: &mut Context, reason: String) -> HandlerResult<RpcResult<String>> {
        if reason != REASON_REFILLED && reason != REASON_STOP_REPLY {
            return Err(HandlerError::new("InvalidReason", format!("unknown reason {reason}")));
        }
        if let Some(existing) = ENDED_BY.get(context)? {
            return Ok(RpcResult::new(existing));
        }
        ENDED_BY.set(context, reason.clone())?;
        END_SIGNAL.publish(context, reason.clone())?;
        Ok(RpcResult::new(reason))
    }

    fn get_reminder_state(&self, context: &mut Context) -> HandlerResult<RpcResult<ReminderState>> {
        let ended = ENDED_BY.get(context)?;
        Ok(RpcResult::new(ReminderState {
            prescription_id: PRESCRIPTION_ID.get(context)?.unwrap_or_default(),
            status: if ended.is_some() { "ended" } else { "active" }.to_string(),
            ended_by: ended,
            reminders_sent: SENT.get(context)?.unwrap_or(0),
            reminders_failed: FAILED.get(context)?.unwrap_or(0),
            chosen_time_text: CHOSEN_TEXT.get(context)?.unwrap_or_default(),
            chosen_time_unreadable: UNREADABLE.get(context)?.unwrap_or(false),
            first_reminder_epoch: FIRST_EPOCH.get(context)?.unwrap_or(0),
            next_reminder_epoch: NEXT_EPOCH.get(context)?,
            last_message_id: LAST_MESSAGE.get(context)?,
        }))
    }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Reads the chosen first reminder time, or falls back to sending right away."
#[derive(Default)]
struct ScheduleReminders;

impl Step for ScheduleReminders {
    type Input = PrescriptionRequest;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let now = now_epoch();
        let parsed = parse_local_time(&input.first_reminder_text);
        // Unreadable: first reminder immediately, cadence anchored at now.
        let anchor = parsed.unwrap_or(now);
        PRESCRIPTION_ID.set(context, input.prescription_id.clone())?;
        PHONE.set(context, input.phone_number.clone())?;
        CHOSEN_TEXT.set(context, input.first_reminder_text.clone())?;
        UNREADABLE.set(context, parsed.is_none())?;
        FIRST_EPOCH.set(context, anchor)?;
        NEXT_EPOCH.set(context, anchor)?;
        STATUS.set(context, "active".to_string())?;
        SENT.set(context, 0)?;
        FAILED.set(context, 0)?;
        Ok(StepDecision::go_to(&WaitReminder, Occurrence { number: 0, anchor_epoch: anchor }))
    }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Waits until the next reminder is due, or until reminders are ended."
#[derive(Default)]
struct WaitReminder;

impl Step for WaitReminder {
    type Input = Occurrence;

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        let delay = input.due() - now_epoch();
        if delay <= 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([
            Timer::by_duration(Duration::from_secs(delay as u64)),
            END_SIGNAL.for_one(),
        ]))
    }

    fn execute(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(&DecideReminder, input))
    }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Under the end lock, either closes the Flow because reminders ended or approves this reminder."
#[derive(Default)]
struct DecideReminder;

impl Step for DecideReminder {
    type Input = Occurrence;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(ENDED_BY.lock())
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        if let Some(reason) = ENDED_BY.get(context)? {
            STATUS.set(context, "ended".to_string())?;
            return Ok(StepDecision::force_complete(reason));
        }
        NEXT_EPOCH.set(context, input.due())?;
        Ok(StepDecision::go_to(&SendReminder, input))
    }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Sends one text message keyed by prescription and occurrence so the gateway drops repeats."
#[derive(Default)]
struct SendReminder;

impl Step for SendReminder {
    type Input = Occurrence;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .maximum_interval(Duration::from_secs(60))
                    .total_duration(Duration::from_secs(6 * 3600)),
            )
            .on_execute_failure_proceed_to(&SkipFailedReminder)
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let prescription = PRESCRIPTION_ID.get_required(context)?;
        let phone = PHONE.get_required(context)?;
        // Stable across retries, overlapping attempts, and time travel.
        let reference = format!("rx-{prescription}-reminder-{}", input.number);
        let text = format!(
            "Pharmacy reminder: your prescription {prescription} is due for a refill. Reply STOP to stop reminders."
        );
        let base = std::env::var("DEX_TEST_SERVICES_URL")
            .map_err(|e| HandlerError::new("MissingServicesUrl", e.to_string()))?;
        let response = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(30))
            .build()
            .post(&format!("{}/sms/messages", base.trim_end_matches('/')))
            .send_json(serde_json::json!({
                "reference": reference,
                "phone_number": phone,
                "text": text,
                "tag": format!("{prescription}#{}", input.number),
            }))
            .map_err(|e| HandlerError::new("SmsGatewayError", e.to_string()))?;
        let body: serde_json::Value = response
            .into_json()
            .map_err(|e| HandlerError::new("SmsGatewayBadResponse", e.to_string()))?;
        if let Some(id) = body.get("message_id").and_then(|v| v.as_str()) {
            LAST_MESSAGE.set(context, id.to_string())?;
        }
        SENT.set(context, SENT.get(context)?.unwrap_or(0) + 1)?;
        let next = input.next();
        NEXT_EPOCH.set(context, next.due())?;
        Ok(StepDecision::go_to(&WaitReminder, next))
    }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Counts a reminder the gateway kept rejecting and carries on with the next one."
#[derive(Default)]
struct SkipFailedReminder;

impl Step for SkipFailedReminder {
    type Input = Occurrence;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        FAILED.set(context, FAILED.get(context)?.unwrap_or(0) + 1)?;
        let next = input.next();
        NEXT_EPOCH.set(context, next.due())?;
        Ok(StepDecision::go_to(&WaitReminder, next))
    }
}

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(PrescriptionReminderFlow::default())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses() {
        assert_eq!(parse_local_time("2026-12-01 09:00 Europe/Berlin"), Some(1796112000));
        assert_eq!(parse_local_time("tomorrow morning"), None);
        assert_eq!(parse_local_time("2026-12-01 09:00 Mars/Base"), None);
        assert_eq!(parse_local_time("2026-03-29 02:30 Europe/Berlin"), None);
        assert_eq!(parse_local_time("2026-13-01 09:00 Europe/Berlin"), None);
    }
}
