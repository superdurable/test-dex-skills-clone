use chrono::{NaiveDateTime, TimeZone};
use chrono_tz::Tz;
use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerResult, PersistenceSchema, Rpc, RpcList, Step,
    StepDecision, StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};
use std::{sync::LazyLock, time::Duration};

const THREE_DAYS: Duration = Duration::from_secs(3 * 24 * 60 * 60);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Prescription {
    pub phone: String,
    pub chosen_time: String,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ReminderState {
    pub unreadable_time: bool,
    pub sent: u64,
    pub ended_by: Option<EndReason>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum EndReason {
    Refilled,
    Stop,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Schedule {
    pub prescription: Prescription,
    pub delay_seconds: u64,
}

pub static STATE: LazyLock<Attribute<ReminderState>> =
    LazyLock::new(|| Attribute::new("reminder-state"));
static END: LazyLock<Channel<()>> = LazyLock::new(|| Channel::new("end-reminders"));
pub const REFILL: Rpc<(), ()> = Rpc::new("RecordRefill");
pub const STOP: Rpc<(), ()> = Rpc::new("RecordStop");

#[derive(Default)]
pub struct PrescriptionReminders {
    prepare: PrepareReminder,
    remind: SendReminder,
}
impl Flow for PrescriptionReminders {
    type StartInput = Prescription;
    fn steps(&self) -> StepList<'_, Prescription> {
        StepList::start(&self.prepare).and(&self.remind)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&STATE).channel(&END)
    }
    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .procedure_without_input(REFILL.lock(STATE.lock()), Self::refill)
            .procedure_without_input(STOP.lock(STATE.lock()), Self::stop)
    }
}
impl PrescriptionReminders {
    fn end(&self, ctx: &mut Context, reason: EndReason) -> HandlerResult<()> {
        let mut s = STATE.get(ctx)?.unwrap_or_default();
        if s.ended_by.is_none() {
            s.ended_by = Some(reason);
            STATE.set(ctx, s)?;
            END.publish(ctx, ())?;
        }
        Ok(())
    }
    fn refill(&self, ctx: &mut Context) -> HandlerResult<()> {
        self.end(ctx, EndReason::Refilled)
    }
    fn stop(&self, ctx: &mut Context) -> HandlerResult<()> {
        self.end(ctx, EndReason::Stop)
    }
}

// dex:group group-id:scheduling group-label:"Scheduling"
// dex:explanation text:"Interpret the chosen local time and record whether it was readable."
#[derive(Default)]
struct PrepareReminder;
impl Step for PrepareReminder {
    type Input = Prescription;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(STATE.lock())
    }
    fn execute(&self, ctx: &mut Context, p: Prescription) -> HandlerResult<StepDecision> {
        let parsed = parse_time(&p.chosen_time);
        let mut state = STATE.get(ctx)?.unwrap_or_default();
        state.unreadable_time = parsed.is_none();
        STATE.set(ctx, state.clone())?;
        if state.ended_by.is_some() {
            return Ok(StepDecision::graceful_complete(state));
        }
        let start: chrono::DateTime<chrono::Utc> = ctx.flow_started_at().into();
        let delay_seconds = parsed
            .map(|t| (t - start).num_seconds().max(0) as u64)
            .unwrap_or(0);
        Ok(StepDecision::go_to(
            &SendReminder,
            Schedule {
                prescription: p,
                delay_seconds,
            },
        ))
    }
}
fn parse_time(text: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    let (local, zone) = text.rsplit_once(' ')?;
    let local = NaiveDateTime::parse_from_str(local, "%Y-%m-%d %H:%M").ok()?;
    let zone: Tz = zone.parse().ok()?;
    zone.from_local_datetime(&local)
        .single()
        .map(|t| t.with_timezone(&chrono::Utc))
}

// dex:group group-id:reminders group-label:"Reminders"
// dex:explanation text:"Wait for the next reminder or a stop and send with a stable reference."
#[derive(Default)]
struct SendReminder;
impl Step for SendReminder {
    type Input = Schedule;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(STATE.lock())
    }
    fn wait_for(&self, _ctx: &mut Context, s: Schedule) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            Timer::by_duration(Duration::from_secs(s.delay_seconds)).with_id("reminder"),
            END.for_one(),
        ]))
    }
    fn execute(&self, ctx: &mut Context, mut s: Schedule) -> HandlerResult<StepDecision> {
        let mut state = STATE.get(ctx)?.unwrap_or_default();
        if state.ended_by.is_some() {
            return Ok(StepDecision::graceful_complete(state));
        }
        if !ctx.has_any_timer_fired() {
            return Ok(StepDecision::go_to(&SendReminder, s));
        }
        let reference = format!("{}:{}", ctx.flow_id(), state.sent + 1);
        send_sms(&s.prescription.phone, &reference)?;
        state.sent += 1;
        STATE.set(ctx, state)?;
        s.delay_seconds = THREE_DAYS.as_secs();
        Ok(StepDecision::go_to(&SendReminder, s))
    }
}
// Fixed-result stand-in. A real gateway must durably deduplicate this reference.
fn send_sms(_phone: &str, _reference: &str) -> HandlerResult<()> {
    Ok(())
}
