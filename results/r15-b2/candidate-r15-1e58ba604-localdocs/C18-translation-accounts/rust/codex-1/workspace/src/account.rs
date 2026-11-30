use std::{
    collections::VecDeque,
    sync::{Arc, LazyLock},
    time::{Duration, SystemTime},
};

use dex_sdk::{
    Attribute, Client, Context, Flow, FlowStatus, HandlerResult, PersistenceSchema, Rpc, RpcList,
    RpcResult, SdkError, SdkResult, StartFlowOptions, Step, StepDecision, StepList, StepMovement,
    StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::translation::VENDOR_MAX_DURATION;

const RUNNING_LIMIT: usize = 25;
const WAITING_LIMIT: usize = 500;

pub const ACCOUNTS: [&str; 4] = ["account-1", "account-2", "account-3", "account-4"];

pub fn for_customer(customer: &str) -> &'static str {
    // FNV-1a over UTF-8, with a fixed account order.
    let hash = customer.bytes().fold(0xcbf29ce484222325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    ACCOUNTS[(hash % ACCOUNTS.len() as u64) as usize]
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct JobRun {
    pub translation_number: String,
    pub run_id: String,
}

impl JobRun {
    pub fn current(ctx: &Context) -> Self {
        Self {
            translation_number: ctx.flow_id().to_owned(),
            run_id: ctx.run_id().to_owned(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Offer {
    pub job: JobRun,
    pub submitted_at: SystemTime,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Admission {
    Waiting,
    Ready,
    Reserved,
    Full,
    IntakeClosed,
    Absent,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Intake {
    Open,
    Draining,
    Closed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Reservation {
    job: JobRun,
    reclaim_after: Option<SystemTime>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AccountState {
    intake: Intake,
    close_requested_at: Option<SystemTime>,
    waiting: VecDeque<JobRun>,
    running: Vec<Reservation>,
    watching: bool,
}

impl Default for AccountState {
    fn default() -> Self {
        Self {
            intake: Intake::Closed,
            close_requested_at: None,
            waiting: VecDeque::new(),
            running: Vec::new(),
            watching: false,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AccountView {
    account: String,
    intake: Intake,
    waiting: usize,
    running: usize,
}

impl AccountState {
    pub fn view(&self, account: &str) -> AccountView {
        AccountView {
            account: account.to_owned(),
            intake: self.intake,
            waiting: self.waiting.len(),
            running: self.running.len(),
        }
    }

    fn admission(&self, job: &JobRun) -> Admission {
        if self.running.iter().any(|slot| slot.job == *job) {
            Admission::Reserved
        } else if self.waiting.contains(job) {
            Admission::Waiting
        } else {
            Admission::Absent
        }
    }

    fn availability(&self, job: &JobRun) -> Admission {
        let admission = self.admission(job);
        if !matches!(self.intake, Intake::Open) || !matches!(admission, Admission::Waiting) {
            return admission;
        }
        let vacancies = RUNNING_LIMIT - self.running.len();
        let eligible = self.waiting.iter().filter(|waiting| {
            !self
                .running
                .iter()
                .any(|reservation| reservation.job.translation_number == waiting.translation_number)
        });
        if eligible.take(vacancies).any(|waiting| waiting == job) {
            Admission::Ready
        } else {
            Admission::Waiting
        }
    }

    fn finish_drain(&mut self) {
        if matches!(self.intake, Intake::Draining) && self.running.is_empty() {
            self.intake = Intake::Closed;
        }
    }
}

pub static ACCOUNT_STATE: LazyLock<Attribute<AccountState>> =
    LazyLock::new(|| Attribute::new("account-state"));

pub const OFFER_TRANSLATION: Rpc<Offer, Admission> = Rpc::new("OfferTranslation");
pub const CHECK_RESERVATION: Rpc<JobRun, Admission> = Rpc::new("CheckReservation");
pub const CLAIM_RESERVATION: Rpc<JobRun, Admission> = Rpc::new("ClaimReservation");
pub const RELEASE_RESERVATION: Rpc<JobRun, ()> = Rpc::new("ReleaseReservation");
pub const CLOSE_INTAKE: Rpc<(), AccountView> = Rpc::new("CloseIntake");

pub struct VendorAccountFlow {
    inspect: InspectReservations,
    reclaim: ReclaimReservations,
}

impl VendorAccountFlow {
    pub fn new(client: Option<Arc<Client>>) -> Self {
        Self {
            inspect: InspectReservations { client },
            reclaim: ReclaimReservations,
        }
    }

    fn offer(&self, ctx: &mut Context, offer: Offer) -> HandlerResult<RpcResult<Admission>> {
        let mut state = ACCOUNT_STATE.get_required(ctx)?;
        match state.availability(&offer.job) {
            Admission::Absent => {}
            existing => return Ok(RpcResult::new(existing)),
        }
        let reopened = match state.intake {
            Intake::Open => false,
            Intake::Closed
                if state
                    .close_requested_at
                    .is_none_or(|cutoff| offer.submitted_at > cutoff) =>
            {
                state.intake = Intake::Open;
                true
            }
            _ => return Ok(RpcResult::new(Admission::IntakeClosed)),
        };

        if state.waiting.len() >= WAITING_LIMIT {
            if reopened {
                ACCOUNT_STATE.set(ctx, state)?;
            }
            return Ok(RpcResult::new(Admission::Full));
        }

        state.waiting.push_back(offer.job.clone());
        let mut reply = RpcResult::new(state.availability(&offer.job));
        if !state.watching {
            state.watching = true;
            reply = reply.then(StepMovement::to(&self.inspect, ()));
        }
        ACCOUNT_STATE.set(ctx, state)?;
        Ok(reply)
    }

    fn check(&self, ctx: &mut Context, job: JobRun) -> HandlerResult<RpcResult<Admission>> {
        Ok(RpcResult::new(
            ACCOUNT_STATE.get_required(ctx)?.availability(&job),
        ))
    }

    fn claim(&self, ctx: &mut Context, job: JobRun) -> HandlerResult<RpcResult<Admission>> {
        let mut state = ACCOUNT_STATE.get_required(ctx)?;
        let admission = state.availability(&job);
        if !matches!(admission, Admission::Ready) {
            return Ok(RpcResult::new(admission));
        }
        state.waiting.retain(|waiting| *waiting != job);
        state.running.push(Reservation {
            job,
            reclaim_after: None,
        });
        ACCOUNT_STATE.set(ctx, state)?;
        Ok(RpcResult::new(Admission::Reserved))
    }

    fn release(&self, ctx: &mut Context, job: JobRun) -> HandlerResult<()> {
        let mut state = ACCOUNT_STATE.get_required(ctx)?;
        if matches!(state.admission(&job), Admission::Absent) {
            return Ok(());
        }
        state.waiting.retain(|waiting| *waiting != job);
        state.running.retain(|slot| slot.job != job);
        state.finish_drain();
        ACCOUNT_STATE.set(ctx, state)
    }

    fn close(&self, ctx: &mut Context) -> HandlerResult<RpcResult<AccountView>> {
        let mut state = ACCOUNT_STATE.get_required(ctx)?;
        state.close_requested_at = Some(SystemTime::now());
        state.intake = Intake::Draining;
        state.finish_drain();
        let view = state.view(ctx.flow_id());
        ACCOUNT_STATE.set(ctx, state)?;
        Ok(RpcResult::new(view))
    }
}

impl Flow for VendorAccountFlow {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, ()> {
        StepList::empty().and(&self.inspect).and(&self.reclaim)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&ACCOUNT_STATE)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(OFFER_TRANSLATION.lock(ACCOUNT_STATE.lock()), Self::offer)
            .function(CHECK_RESERVATION, Self::check)
            .function(CLAIM_RESERVATION.lock(ACCOUNT_STATE.lock()), Self::claim)
            .procedure(
                RELEASE_RESERVATION.lock(ACCOUNT_STATE.lock()),
                Self::release,
            )
            .function_without_input(CLOSE_INTAKE.lock(ACCOUNT_STATE.lock()), Self::close)
    }
}

pub fn ensure_account(client: &Client, account: &str) -> SdkResult<()> {
    let options = StartFlowOptions::new()
        .request_id(format!("create:{account}"))
        .ignore_already_started(true)
        .initial_attribute(&ACCOUNT_STATE, AccountState::default());
    client
        .start_flow_with_options(&VendorAccountFlow::new(None), account, (), options)
        .map(|_| ())
}

// dex:group group-id:account-capacity group-label:"Account capacity"
// dex:explanation text:"Checks for ended translation runs that could not release their reservations."
struct InspectReservations {
    client: Option<Arc<Client>>,
}

impl Step for InspectReservations {
    type Input = ();

    fn options(&self) -> StepOptions<()> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(300))
            .heartbeat_timeout(Duration::from_secs(90))
    }

    fn wait_for(&self, _: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(Duration::from_secs(60))))
    }

    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let state = ACCOUNT_STATE.get_required(ctx)?;
        let client = self
            .client
            .as_deref()
            .ok_or_else(crate::missing_worker_dependency)?;
        let mut ended = Vec::new();
        for job in state
            .running
            .iter()
            .map(|slot| &slot.job)
            .chain(&state.waiting)
        {
            ctx.record_heartbeat()?;
            // A newer run can only be started after the tracked run ended.
            let terminal = match client.describe_flow(&job.translation_number) {
                Ok(info) => info.run_id != job.run_id || info.status != FlowStatus::Running,
                Err(SdkError::FlowNotFound { .. }) => true,
                Err(error) => {
                    tracing::warn!(flow_id = %job.translation_number, %error, "Could not reconcile translation");
                    // Try again on the next scan. Keep the reservation meanwhile.
                    false
                }
            };
            if terminal {
                ended.push(job.clone());
            }
        }
        Ok(StepDecision::go_to(&ReclaimReservations, ended))
    }
}

// dex:group group-id:account-capacity group-label:"Account capacity"
// dex:explanation text:"Removes abandoned queue entries and safely reclaims abandoned vendor slots."
struct ReclaimReservations;

impl Step for ReclaimReservations {
    type Input = Vec<JobRun>;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(ACCOUNT_STATE.lock())
    }

    fn execute(&self, ctx: &mut Context, ended: Self::Input) -> HandlerResult<StepDecision> {
        let mut state = ACCOUNT_STATE.get_required(ctx)?;
        let now = SystemTime::now();
        state.waiting.retain(|job| !ended.contains(job));
        state.running.retain_mut(|slot| {
            if ended.contains(&slot.job) {
                // Abrupt termination gives no receipt for the vendor call.
                let deadline = slot.reclaim_after.get_or_insert(now + VENDOR_MAX_DURATION);
                return *deadline > now;
            }
            true
        });
        state.finish_drain();
        state.watching = !state.waiting.is_empty() || !state.running.is_empty();
        let watching = state.watching;
        ACCOUNT_STATE.set(ctx, state)?;
        if watching {
            return Ok(StepDecision::go_to(
                &InspectReservations { client: None },
                (),
            ));
        }
        Ok(StepDecision::dead_end())
    }
}
