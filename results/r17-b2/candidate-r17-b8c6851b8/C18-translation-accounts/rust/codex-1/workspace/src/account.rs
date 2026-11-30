use crate::{
    model::{RUNNING_LIMIT, Ticket, WAITING_LIMIT, unix_micros},
    translation::GRANT_LEASE,
};
use dex_sdk::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    sync::{Arc, LazyLock},
    time::{Duration, SystemTime},
};

pub static INTAKE: LazyLock<Attribute<Intake>> = LazyLock::new(|| Attribute::new("intake"));
pub const OFFER_DOCUMENT: Rpc<Offer, bool> = Rpc::new("OfferDocument");
pub const REMOVE_WAITING: Rpc<Ticket, bool> = Rpc::new("RemoveWaiting");
pub const CLOSE_INTAKE: Rpc<(), AccountStatus> = Rpc::new("CloseIntake");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Offer {
    pub ticket: Ticket,
    pub submitted_at: u64,
    pub reconcile_only: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum IntakeMode {
    #[default]
    Open,
    Draining,
    Closed,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Intake {
    mode: IntakeMode,
    close_requested_at: u64,
    waiting: VecDeque<Ticket>,
    running: Vec<Ticket>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AccountStatus {
    pub account: String,
    pub mode: IntakeMode,
    pub waiting: usize,
    pub running: usize,
}

impl Intake {
    pub fn status(&self, account: &str) -> AccountStatus {
        AccountStatus {
            account: account.to_owned(),
            mode: self.mode,
            waiting: self.waiting.len(),
            running: self.running.len(),
        }
    }

    fn reserve_waiting(&mut self) -> Vec<Ticket> {
        let mut reserved = Vec::new();
        if self.mode == IntakeMode::Open {
            while self.running.len() < RUNNING_LIMIT {
                let Some(ticket) = self.waiting.pop_front() else {
                    break;
                };
                self.running.push(ticket.clone());
                reserved.push(ticket);
            }
        }
        reserved
    }

    fn offer(&mut self, offer: Offer) -> Option<Vec<Ticket>> {
        if self.waiting.contains(&offer.ticket) || self.running.contains(&offer.ticket) {
            return Some(Vec::new());
        }
        if offer.reconcile_only {
            return None;
        }
        match self.mode {
            IntakeMode::Draining => return None,
            IntakeMode::Closed if offer.submitted_at <= self.close_requested_at => return None,
            IntakeMode::Closed => self.mode = IntakeMode::Open,
            IntakeMode::Open => {}
        }

        // On reopening, give the documents already in the queue the first leases.
        let mut reserved = self.reserve_waiting();
        if self.waiting.len() >= WAITING_LIMIT {
            return None;
        }
        self.waiting.push_back(offer.ticket);
        reserved.extend(self.reserve_waiting());
        Some(reserved)
    }
}

#[derive(Default)]
pub struct AccountFlow {
    monitor: MonitorTranslation,
    release: ReleaseLease,
}

impl AccountFlow {
    pub fn new(client: Arc<Client>) -> Self {
        Self {
            monitor: MonitorTranslation {
                client: Some(client),
            },
            ..Self::default()
        }
    }

    fn offer_document(&self, ctx: &mut Context, offer: Offer) -> HandlerResult<RpcResult<bool>> {
        let mut intake = INTAKE.get(ctx)?.unwrap_or_default();
        let Some(reserved) = intake.offer(offer) else {
            return Ok(RpcResult::new(false));
        };

        INTAKE.set(ctx, intake)?;
        let mut result = RpcResult::new(true);
        for ticket in reserved {
            result = result.then(StepMovement::to(&self.monitor, MonitorInput::new(ticket)));
        }
        Ok(result)
    }

    fn remove_waiting(&self, ctx: &mut Context, ticket: Ticket) -> HandlerResult<RpcResult<bool>> {
        let mut intake = INTAKE.get(ctx)?.unwrap_or_default();
        if let Some(index) = intake.waiting.iter().position(|job| job == &ticket) {
            intake.waiting.remove(index);
            INTAKE.set(ctx, intake)?;
        }
        Ok(RpcResult::new(true))
    }

    fn close_intake(&self, ctx: &mut Context) -> HandlerResult<RpcResult<AccountStatus>> {
        let mut intake = INTAKE.get(ctx)?.unwrap_or_default();
        if intake.mode == IntakeMode::Open {
            intake.close_requested_at = unix_micros(SystemTime::now());
            intake.mode = if intake.running.is_empty() {
                IntakeMode::Closed
            } else {
                IntakeMode::Draining
            };
            INTAKE.set(ctx, intake.clone())?;
        }
        Ok(RpcResult::new(intake.status(ctx.flow_id())))
    }
}

impl Flow for AccountFlow {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, ()> {
        StepList::empty().and(&self.monitor).and(&self.release)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&INTAKE)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(OFFER_DOCUMENT.lock(INTAKE.lock()), Self::offer_document)
            .function(REMOVE_WAITING.lock(INTAKE.lock()), Self::remove_waiting)
            .function_without_input(CLOSE_INTAKE.lock(INTAKE.lock()), Self::close_intake)
    }
}

pub fn ensure_account(client: &Client, account: &str) -> SdkResult<String> {
    client.start_flow_with_options(
        &AccountFlow::default(),
        account,
        (),
        StartFlowOptions::new()
            .request_id(format!("initialize-{account}"))
            .ignore_already_started(true),
    )
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct MonitorInput {
    ticket: Ticket,
    poll: bool,
    granted: bool,
}

impl MonitorInput {
    fn new(ticket: Ticket) -> Self {
        Self {
            ticket,
            poll: false,
            granted: false,
        }
    }
}

// dex:group group-id:leases group-label:"Translation leases"
// dex:explanation text:"Authorize one translation run and reconcile its terminal status."
#[derive(Default)]
struct MonitorTranslation {
    client: Option<Arc<Client>>,
}

impl Step for MonitorTranslation {
    type Input = MonitorInput;

    fn wait_for(&self, _: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        if input.poll {
            return Ok(Wait::until(Timer::by_duration(Duration::from_secs(2))));
        }
        Ok(Wait::skip_immediately())
    }

    fn execute(&self, _: &mut Context, mut input: Self::Input) -> HandlerResult<StepDecision> {
        let client = self.client.as_ref().expect("worker client");
        let job = &input.ticket.translation_number;
        // The Rust Client describes the latest run. This Flow ID can only be
        // reused after the prior run stopped, so a newer ID also settles this lease.
        match client.describe_flow(job) {
            Ok(info)
                if info.run_id != input.ticket.run_id || info.status != FlowStatus::Running =>
            {
                return Ok(StepDecision::go_to(&ReleaseLease, input.ticket));
            }
            Err(SdkError::FlowNotFound { .. }) => {
                return Ok(StepDecision::go_to(&ReleaseLease, input.ticket));
            }
            Ok(_) if !input.granted => {
                match client.invoke_rpc(job, GRANT_LEASE, input.ticket.run_id.clone()) {
                    Ok(granted) => input.granted = granted,
                    Err(error) => tracing::debug!(%job, %error, "lease grant will be reconciled"),
                }
            }
            Ok(_) => {}
            Err(error) => tracing::warn!(%job, %error, "could not read translation status"),
        }
        input.poll = true;
        Ok(StepDecision::go_to(self, input))
    }
}

// dex:group group-id:leases group-label:"Translation leases"
// dex:explanation text:"Release a finished translation's slot and schedule the next waiting document."
#[derive(Default)]
struct ReleaseLease;

impl Step for ReleaseLease {
    type Input = Ticket;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(INTAKE.lock())
    }

    fn execute(&self, ctx: &mut Context, ticket: Ticket) -> HandlerResult<StepDecision> {
        let mut intake = INTAKE.get(ctx)?.unwrap_or_default();
        intake.running.retain(|lease| lease != &ticket);
        if intake.mode == IntakeMode::Draining && intake.running.is_empty() {
            intake.mode = IntakeMode::Closed;
        }
        let reserved = intake.reserve_waiting();
        INTAKE.set(ctx, intake)?;
        if reserved.is_empty() {
            return Ok(StepDecision::dead_end());
        }
        Ok(StepDecision::go_to_many(reserved.into_iter().map(
            |ticket| StepMovement::to(&MonitorTranslation::default(), MonitorInput::new(ticket)),
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer(number: usize, submitted_at: u64) -> Offer {
        Offer {
            ticket: Ticket {
                translation_number: format!("T-{number}"),
                run_id: format!("run-{number}"),
            },
            submitted_at,
            reconcile_only: false,
        }
    }

    #[test]
    fn full_queue_refuses_new_work_but_acknowledges_admitted_tickets() {
        let mut intake = Intake::default();
        for i in 0..(RUNNING_LIMIT + WAITING_LIMIT) {
            assert!(intake.offer(offer(i, 1)).is_some());
        }
        assert_eq!(intake.running.len(), RUNNING_LIMIT);
        assert_eq!(intake.waiting.len(), WAITING_LIMIT);
        assert!(intake.offer(offer(RUNNING_LIMIT, 1)).unwrap().is_empty());
        assert!(
            intake
                .offer(offer(RUNNING_LIMIT + WAITING_LIMIT, 1))
                .is_none()
        );

        intake.running.remove(0);
        assert_eq!(
            intake.reserve_waiting(),
            vec![offer(RUNNING_LIMIT, 1).ticket]
        );
        assert!(
            intake
                .offer(offer(RUNNING_LIMIT + WAITING_LIMIT, 1))
                .is_some()
        );
        assert_eq!(intake.waiting.len(), WAITING_LIMIT);
    }

    #[test]
    fn reopening_waits_for_drain_and_reserves_existing_queue_first() {
        let mut intake = Intake {
            mode: IntakeMode::Draining,
            close_requested_at: 10,
            waiting: (0..WAITING_LIMIT).map(|i| offer(i, 1).ticket).collect(),
            running: vec![offer(WAITING_LIMIT, 1).ticket],
        };
        assert!(intake.offer(offer(WAITING_LIMIT + 1, 11)).is_none());
        assert!(intake.reserve_waiting().is_empty());

        intake.running.clear();
        intake.mode = IntakeMode::Closed;
        assert!(intake.offer(offer(WAITING_LIMIT + 1, 9)).is_none());
        let reserved = intake.offer(offer(WAITING_LIMIT + 1, 11)).unwrap();
        assert_eq!(intake.mode, IntakeMode::Open);
        assert_eq!(reserved.len(), RUNNING_LIMIT);
        assert_eq!(reserved[0], offer(0, 1).ticket);
        assert_eq!(intake.waiting.len(), WAITING_LIMIT - RUNNING_LIMIT + 1);
        assert_eq!(
            intake.waiting.back(),
            Some(&offer(WAITING_LIMIT + 1, 11).ticket)
        );
    }
}
