use std::collections::VecDeque;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use dex_sdk::*;
use serde::{Deserialize, Serialize};

use crate::model::{Outcome, RUNNING_LIMIT, Ticket, VENDOR_LIMIT, WAITING_LIMIT, durable_step};
use crate::submission::{Phase, RECORD_TRANSLATION, SUBMISSION, Settlement};
use crate::translation::{JOB, JOB_OUTCOME, Job, TranslationFlow};

pub static ACCOUNT: LazyLock<Attribute<Account>> =
    LazyLock::new(|| Attribute::new("vendor-account"));
pub const OFFER_DOCUMENT: Rpc<Ticket, bool> = Rpc::new("OfferDocument");
pub const CLOSE_INTAKE: Rpc<(), Intake> = Rpc::new("CloseIntake");

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Intake {
    #[default]
    Open,
    Draining,
    Closed,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Account {
    pub intake: Intake,
    pub waiting: VecDeque<Ticket>,
    pub active: Vec<Ticket>,
}

impl Account {
    fn offer(&mut self, ticket: Ticket) -> Admission {
        if self.waiting.contains(&ticket) || self.active.contains(&ticket) {
            return Admission::AlreadyAdmitted;
        }
        if self.intake == Intake::Draining
            || (self.intake == Intake::Open && self.waiting.len() == WAITING_LIMIT)
        {
            return Admission::Refused;
        }
        self.intake = Intake::Open;
        // At reopen, a full queue gives its oldest tickets the new slots first.
        let mut reserved = self.reserve();
        self.waiting.push_back(ticket);
        reserved.extend(self.reserve());
        Admission::Accepted(reserved)
    }

    fn close(&mut self) {
        self.intake = if self.active.is_empty() {
            Intake::Closed
        } else {
            Intake::Draining
        };
    }

    fn release(&mut self, ticket: &Ticket) -> Vec<Ticket> {
        self.active.retain(|active| active != ticket);
        if self.intake == Intake::Draining && self.active.is_empty() {
            self.intake = Intake::Closed;
        }
        self.reserve()
    }

    fn reserve(&mut self) -> Vec<Ticket> {
        let mut reserved = Vec::new();
        if self.intake == Intake::Open {
            while self.active.len() < RUNNING_LIMIT {
                let Some(ticket) = self.waiting.pop_front() else {
                    break;
                };
                self.active.push(ticket.clone());
                reserved.push(ticket);
            }
        }
        reserved
    }
}

enum Admission {
    Accepted(Vec<Ticket>),
    AlreadyAdmitted,
    Refused,
}

pub struct VendorAccountFlow {
    start: StartTranslation,
    observe: ObserveTranslation,
    settle_unknown: SettleUnknownTranslation,
    report: ReportTranslation,
    release: ReleaseSlot,
}

impl VendorAccountFlow {
    pub fn new(client: Option<Arc<Client>>) -> Self {
        Self {
            start: StartTranslation {
                client: client.clone(),
            },
            observe: ObserveTranslation {
                client: client.clone(),
            },
            settle_unknown: SettleUnknownTranslation,
            report: ReportTranslation { client },
            release: ReleaseSlot,
        }
    }

    fn offer_document(&self, ctx: &mut Context, ticket: Ticket) -> HandlerResult<RpcResult<bool>> {
        let mut state = ACCOUNT.get_required(ctx)?;
        let reserved = match state.offer(ticket) {
            Admission::Accepted(reserved) => reserved,
            Admission::AlreadyAdmitted => return Ok(RpcResult::new(true)),
            Admission::Refused => return Ok(RpcResult::new(false)),
        };
        ACCOUNT.set(ctx, state)?;
        let mut result = RpcResult::new(true);
        for ticket in reserved {
            result = result.then(StepMovement::to(
                &self.start,
                Launch {
                    ticket,
                    delayed: false,
                },
            ));
        }
        Ok(result)
    }

    fn close_intake(&self, ctx: &mut Context) -> HandlerResult<RpcResult<Intake>> {
        let mut state = ACCOUNT.get_required(ctx)?;
        state.close();
        let intake = state.intake;
        ACCOUNT.set(ctx, state)?;
        Ok(RpcResult::new(intake))
    }
}

impl Flow for VendorAccountFlow {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::empty()
            .and(&self.start)
            .and(&self.observe)
            .and(&self.settle_unknown)
            .and(&self.report)
            .and(&self.release)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&*ACCOUNT)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(OFFER_DOCUMENT.lock(ACCOUNT.lock()), Self::offer_document)
            .function_without_input(CLOSE_INTAKE.lock(ACCOUNT.lock()), Self::close_intake)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Launch {
    ticket: Ticket,
    delayed: bool,
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Starts the separately tracked translation for a reserved ticket."
struct StartTranslation {
    client: Option<Arc<Client>>,
}

impl Step for StartTranslation {
    type Input = Launch;

    fn options(&self) -> StepOptions<Self::Input> {
        durable_step()
    }

    fn wait_for(&self, _: &mut Context, launch: Launch) -> HandlerResult<Wait> {
        Ok(if launch.delayed {
            Wait::until(Timer::by_duration(Duration::from_secs(3)))
        } else {
            Wait::skip_immediately()
        })
    }

    fn execute(&self, ctx: &mut Context, launch: Launch) -> HandlerResult<StepDecision> {
        let client = self.client.as_ref().expect("worker client");
        let ticket = launch.ticket;
        let retry = Launch {
            ticket: ticket.clone(),
            delayed: true,
        };
        let submission = match client.get_attributes(&ticket.submission_number, (&*SUBMISSION,)) {
            Ok((Some(submission),)) => submission,
            result => {
                tracing::warn!(?result, "cannot read reserved submission");
                return Ok(StepDecision::go_to(self, retry));
            }
        };
        // An offer can be retried after an ambiguous reply, even after that job settled.
        if submission.ticket != ticket || matches!(submission.phase, Phase::Settled { .. }) {
            return Ok(StepDecision::go_to(&ReleaseSlot, ticket));
        }
        if submission.account != ctx.flow_id() {
            return Ok(StepDecision::go_to(&ReleaseSlot, ticket));
        }
        let job = Job {
            ticket: ticket.clone(),
            account: submission.account,
            document: submission.document,
        };
        let flow_id = ticket.job_flow_id();
        let options = StartFlowOptions::new()
            .request_id(&flow_id)
            .ignore_already_started(true)
            .initial_attribute(&JOB, job);
        match client.start_flow_with_options(&TranslationFlow::new(None), &flow_id, (), options) {
            Ok(run_id) => Ok(StepDecision::go_to(
                &ObserveTranslation { client: None },
                Observation {
                    ticket,
                    run_id,
                    delay_secs: initial_poll_delay(),
                },
            )),
            Err(error) => {
                tracing::warn!(%flow_id, %error, "cannot start reserved translation");
                Ok(StepDecision::go_to(self, retry))
            }
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Observation {
    ticket: Ticket,
    run_id: String,
    #[serde(default = "initial_poll_delay")]
    delay_secs: u64,
}

fn initial_poll_delay() -> u64 {
    3
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Reads the reserved translation run until it settles."
struct ObserveTranslation {
    client: Option<Arc<Client>>,
}

impl Step for ObserveTranslation {
    type Input = Observation;

    fn options(&self) -> StepOptions<Self::Input> {
        durable_step()
    }

    fn wait_for(&self, _: &mut Context, observation: Observation) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(Duration::from_secs(
            observation.delay_secs,
        ))))
    }

    fn execute(
        &self,
        _: &mut Context,
        mut observation: Observation,
    ) -> HandlerResult<StepDecision> {
        let client = self.client.as_ref().expect("worker client");
        let flow_id = observation.ticket.job_flow_id();
        observation.delay_secs = (observation.delay_secs * 2).min(60);
        let reason = match client.describe_flow(&flow_id) {
            Ok(info) if info.run_id != observation.run_id => "Translation run was replaced".into(),
            Ok(info) if info.status == FlowStatus::Running => {
                return Ok(StepDecision::go_to(self, observation));
            }
            Ok(info) => match client.get_attributes(&flow_id, (&*JOB_OUTCOME,)) {
                Ok((Some(outcome),)) => {
                    return Ok(StepDecision::go_to(
                        &ReportTranslation { client: None },
                        Report {
                            ticket: observation.ticket,
                            outcome,
                            delayed: false,
                        },
                    ));
                }
                Ok((None,)) | Err(SdkError::FlowNotFound { .. }) => {
                    format!("Translation run ended with status {:?}", info.status)
                }
                Err(error) => {
                    tracing::warn!(%flow_id, %error, "cannot read translation outcome");
                    return Ok(StepDecision::go_to(self, observation));
                }
            },
            Err(SdkError::FlowNotFound { .. }) => "Translation run was not found".into(),
            Err(error) => {
                tracing::warn!(%flow_id, %error, "cannot observe translation");
                return Ok(StepDecision::go_to(self, observation));
            }
        };
        Ok(StepDecision::go_to(
            &SettleUnknownTranslation,
            Report {
                ticket: observation.ticket,
                outcome: Outcome::Failed { reason },
                delayed: false,
            },
        ))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Report {
    ticket: Ticket,
    outcome: Outcome,
    delayed: bool,
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Holds a slot for the vendor's maximum duration after an unexpected run closure."
struct SettleUnknownTranslation;

impl Step for SettleUnknownTranslation {
    type Input = Report;

    fn options(&self) -> StepOptions<Self::Input> {
        durable_step()
    }

    fn wait_for(&self, _: &mut Context, _: Report) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(VENDOR_LIMIT)))
    }

    fn execute(&self, _: &mut Context, report: Report) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(
            &ReportTranslation { client: None },
            report,
        ))
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Records the result on the submission before releasing the vendor slot."
struct ReportTranslation {
    client: Option<Arc<Client>>,
}

impl Step for ReportTranslation {
    type Input = Report;

    fn options(&self) -> StepOptions<Self::Input> {
        durable_step()
    }

    fn wait_for(&self, _: &mut Context, report: Report) -> HandlerResult<Wait> {
        Ok(if report.delayed {
            Wait::until(Timer::by_duration(Duration::from_secs(3)))
        } else {
            Wait::skip_immediately()
        })
    }

    fn execute(&self, _: &mut Context, mut report: Report) -> HandlerResult<StepDecision> {
        let client = self.client.as_ref().expect("worker client");
        let settlement = Settlement {
            attempt: report.ticket.attempt,
            outcome: report.outcome.clone(),
        };
        match client.invoke_rpc(
            &report.ticket.submission_number,
            RECORD_TRANSLATION,
            settlement,
        ) {
            Ok(()) => Ok(StepDecision::go_to(&ReleaseSlot, report.ticket)),
            Err(error) => {
                if !matches!(error, SdkError::RpcLockConflict { .. }) {
                    tracing::warn!(%error, "cannot record translation result");
                }
                report.delayed = true;
                Ok(StepDecision::go_to(self, report))
            }
        }
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Releases a completed reservation and fills free slots while intake is open."
struct ReleaseSlot;

impl Step for ReleaseSlot {
    type Input = Ticket;

    fn options(&self) -> StepOptions<Self::Input> {
        durable_step().execute_lock(ACCOUNT.lock())
    }

    fn execute(&self, ctx: &mut Context, ticket: Ticket) -> HandlerResult<StepDecision> {
        let mut state = ACCOUNT.get_required(ctx)?;
        let reserved = state.release(&ticket);
        ACCOUNT.set(ctx, state)?;
        if reserved.is_empty() {
            return Ok(StepDecision::dead_end());
        }
        Ok(StepDecision::go_to_many(reserved.into_iter().map(
            |ticket| {
                StepMovement::to(
                    &StartTranslation { client: None },
                    Launch {
                        ticket,
                        delayed: false,
                    },
                )
            },
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ticket(number: usize) -> Ticket {
        Ticket {
            submission_number: format!("S-{number}"),
            attempt: 1,
        }
    }

    #[test]
    fn bounds_fifo_and_drain_hold_even_when_the_queue_is_full() {
        let mut account = Account::default();
        for number in 0..RUNNING_LIMIT + WAITING_LIMIT {
            assert!(matches!(
                account.offer(ticket(number)),
                Admission::Accepted(_)
            ));
        }
        assert_eq!(account.active.len(), RUNNING_LIMIT);
        assert_eq!(account.waiting.len(), WAITING_LIMIT);
        let refused = ticket(RUNNING_LIMIT + WAITING_LIMIT);
        assert!(matches!(account.offer(refused.clone()), Admission::Refused));
        assert!(matches!(
            account.offer(ticket(RUNNING_LIMIT)),
            Admission::AlreadyAdmitted
        ));

        account.close();
        for number in 0..RUNNING_LIMIT {
            assert_eq!(account.intake, Intake::Draining);
            assert!(matches!(account.offer(refused.clone()), Admission::Refused));
            assert!(account.release(&ticket(number)).is_empty());
        }
        assert_eq!(account.intake, Intake::Closed);
        assert_eq!(account.waiting.len(), WAITING_LIMIT);
        assert!(matches!(
            account.offer(ticket(RUNNING_LIMIT)),
            Admission::AlreadyAdmitted
        ));
        assert_eq!(account.intake, Intake::Closed);

        let Admission::Accepted(reserved) = account.offer(refused.clone()) else {
            panic!("fresh offer should reopen the account");
        };
        assert_eq!(account.intake, Intake::Open);
        assert_eq!(
            reserved,
            (RUNNING_LIMIT..2 * RUNNING_LIMIT)
                .map(ticket)
                .collect::<Vec<_>>()
        );
        assert_eq!(account.waiting.len(), WAITING_LIMIT - RUNNING_LIMIT + 1);
        assert_eq!(account.waiting.back(), Some(&refused));
    }
}
