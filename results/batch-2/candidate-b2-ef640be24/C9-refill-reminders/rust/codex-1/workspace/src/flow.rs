use chrono::{NaiveDateTime, TimeZone};
use chrono_tz::Tz;
use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerResult, PersistenceSchema, Rpc, RpcList, RpcResult,
    Step, StepDecision, StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};
use std::{
    sync::LazyLock,
    time::{Duration, UNIX_EPOCH},
};

const THREE_DAYS: Duration = Duration::from_secs(3 * 24 * 60 * 60);
pub static STATE: LazyLock<Attribute<State>> =
    LazyLock::new(|| Attribute::new("prescription-state"));
static ENDED: LazyLock<Channel<()>> = LazyLock::new(|| Channel::new("ended"));
pub const END_REMINDERS: Rpc<EndReason, State> = Rpc::new("EndReminders");

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PrescriptionInput {
    pub chosen_time: String,
    pub phone: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum EndReason {
    Refilled,
    Stop,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct State {
    pub initialized: bool,
    pub unreadable_time: bool,
    pub reminders_sent: u64,
    pub ended_by: Option<EndReason>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct WaitInput {
    phone: String,
    first_at_unix: Option<i64>,
}

#[derive(Default)]
pub struct PrescriptionFlow {
    initialize: Initialize,
    remind: Remind,
    recurring: Recurring,
}
impl PrescriptionFlow {
    fn end_reminders(
        &self,
        context: &mut Context,
        reason: EndReason,
    ) -> HandlerResult<RpcResult<State>> {
        let mut state = STATE.get(context)?.unwrap_or_default();
        if state.ended_by.is_none() {
            state.ended_by = Some(reason);
            STATE.set(context, state.clone())?;
            ENDED.publish(context, ())?;
        }
        Ok(RpcResult::new(state))
    }
}
impl Flow for PrescriptionFlow {
    type StartInput = PrescriptionInput;
    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.initialize)
            .and(&self.remind)
            .and(&self.recurring)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&STATE).channel(&ENDED)
    }
    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function(END_REMINDERS.lock(STATE.lock()), Self::end_reminders)
    }
}

// dex:group group-id:setup group-label:"Setup"
// dex:explanation text:"Interpret the pharmacy's local reminder time."
#[derive(Default)]
struct Initialize;
impl Step for Initialize {
    type Input = PrescriptionInput;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(STATE.lock())
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let first_at_unix = parse_time(&input.chosen_time);
        let mut state = STATE.get(context)?.unwrap_or_default();
        state.initialized = true;
        state.unreadable_time = first_at_unix.is_none();
        STATE.set(context, state.clone())?;
        if state.ended_by.is_some() {
            return Ok(StepDecision::graceful_complete(state));
        }
        Ok(StepDecision::go_to(
            &Remind,
            WaitInput {
                phone: input.phone,
                first_at_unix,
            },
        ))
    }
}

// dex:group group-id:reminders group-label:"Reminders"
// dex:explanation text:"Wait for a reminder time or an end request and send the reminder."
#[derive(Default)]
struct Remind;
impl Step for Remind {
    type Input = WaitInput;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_lock(STATE.lock())
            .execute_method_timeout(Duration::from_secs(30))
    }
    fn wait_for(&self, context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        let delay = match input.first_at_unix {
            Some(timestamp) => {
                let now = context
                    .first_attempt_at()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs() as i64;
                Duration::from_secs(timestamp.saturating_sub(now).max(0) as u64)
            }
            None => Duration::ZERO,
        };
        Ok(Wait::any_of([
            ENDED.for_one(),
            Timer::by_duration(delay).with_id("reminder"),
        ]))
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let mut state = STATE.get_required(context)?;
        if state.ended_by.is_some() {
            return Ok(StepDecision::graceful_complete(state));
        }
        if !context.has_any_timer_fired() {
            return Ok(StepDecision::go_to(&Remind, input));
        }
        let reference = format!("{}:{}", context.flow_id(), state.reminders_sent + 1);
        send_sms(&input.phone, &reference);
        state.reminders_sent += 1;
        STATE.set(context, state)?;
        // The next relative timer starts when the next wait is registered.
        Ok(StepDecision::go_to(
            &Recurring,
            WaitInput {
                phone: input.phone,
                first_at_unix: None,
            },
        ))
    }
}

// dex:group group-id:reminders group-label:"Reminders"
// dex:explanation text:"Wait three days between reminders or until reminders end."
#[derive(Default)]
struct Recurring;
impl Step for Recurring {
    type Input = WaitInput;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_lock(STATE.lock())
            .execute_method_timeout(Duration::from_secs(30))
    }
    fn wait_for(&self, _context: &mut Context, _input: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            ENDED.for_one(),
            Timer::by_duration(THREE_DAYS).with_id("reminder"),
        ]))
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let mut state = STATE.get_required(context)?;
        if state.ended_by.is_some() {
            return Ok(StepDecision::graceful_complete(state));
        }
        if !context.has_any_timer_fired() {
            return Ok(StepDecision::go_to(&Recurring, input));
        }
        let reference = format!("{}:{}", context.flow_id(), state.reminders_sent + 1);
        send_sms(&input.phone, &reference);
        state.reminders_sent += 1;
        STATE.set(context, state)?;
        Ok(StepDecision::go_to(&Recurring, input))
    }
}

fn parse_time(text: &str) -> Option<i64> {
    let (date_time, zone) = text.rsplit_once(' ')?;
    let local = NaiveDateTime::parse_from_str(date_time, "%Y-%m-%d %H:%M").ok()?;
    let tz: Tz = zone.parse().ok()?;
    // DST gaps and folds have no unique instant, so treat them as unreadable.
    Some(tz.from_local_datetime(&local).single()?.timestamp())
}

// Fixed-result stand-in. A real gateway must atomically deduplicate the reference.
fn send_sms(_phone: &str, _reference: &str) {}
