use std::sync::{Arc, LazyLock};
use std::time::Duration;

use dex_sdk::*;
use serde::{Deserialize, Serialize};

use crate::account::OFFER_DOCUMENT;
use crate::model::{Document, Outcome, Ticket, durable_step};

pub static SUBMISSION: LazyLock<Attribute<Submission>> =
    LazyLock::new(|| Attribute::new("submission"));
pub const RECORD_TRANSLATION: Rpc<Settlement, ()> = Rpc::new("RecordTranslation");
pub const RETRY_TRANSLATION: Rpc<(), bool> = Rpc::new("RetryTranslation");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Submission {
    pub document: Document,
    pub account: String,
    pub ticket: Ticket,
    pub phase: Phase,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Phase {
    AwaitingAdmission,
    Admitted,
    Settled { outcome: Outcome },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Settlement {
    pub attempt: u64,
    pub outcome: Outcome,
}

pub struct SubmissionFlow {
    offer: OfferDocument,
    mark_admitted: RecordAdmission,
}

impl SubmissionFlow {
    pub fn new(client: Option<Arc<Client>>) -> Self {
        Self {
            offer: OfferDocument { client },
            mark_admitted: RecordAdmission,
        }
    }

    fn record_translation(&self, ctx: &mut Context, settlement: Settlement) -> HandlerResult<()> {
        let mut record = SUBMISSION.get_required(ctx)?;
        if record.ticket.attempt == settlement.attempt
            && !matches!(record.phase, Phase::Settled { .. })
        {
            record.phase = Phase::Settled {
                outcome: settlement.outcome,
            };
            SUBMISSION.set(ctx, record)?;
        }
        Ok(())
    }

    fn retry_translation(&self, ctx: &mut Context) -> HandlerResult<RpcResult<bool>> {
        let mut record = SUBMISSION.get_required(ctx)?;
        if !matches!(
            record.phase,
            Phase::Settled {
                outcome: Outcome::Failed { .. } | Outcome::Stopped { .. }
            }
        ) {
            return Ok(RpcResult::new(false));
        }
        record.ticket.attempt += 1;
        let attempt = record.ticket.attempt;
        record.phase = Phase::AwaitingAdmission;
        SUBMISSION.set(ctx, record)?;
        Ok(RpcResult::new(true).then(StepMovement::to(
            &self.offer,
            Offer {
                attempt,
                delay_secs: 0,
            },
        )))
    }
}

impl Flow for SubmissionFlow {
    type StartInput = Offer;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.offer).and(&self.mark_admitted)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&*SUBMISSION)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .procedure(
                RECORD_TRANSLATION.lock(SUBMISSION.lock()),
                Self::record_translation,
            )
            .function_without_input(
                RETRY_TRANSLATION.lock(SUBMISSION.lock()),
                Self::retry_translation,
            )
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Offer {
    pub attempt: u64,
    #[serde(default)]
    pub delay_secs: u64,
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Offers a durable ticket and tries again later when admission is refused."
struct OfferDocument {
    client: Option<Arc<Client>>,
}

impl Step for OfferDocument {
    type Input = Offer;

    fn options(&self) -> StepOptions<Self::Input> {
        durable_step()
    }

    fn wait_for(&self, _: &mut Context, offer: Offer) -> HandlerResult<Wait> {
        Ok(if offer.delay_secs != 0 {
            Wait::until(Timer::by_duration(Duration::from_secs(offer.delay_secs)))
        } else {
            Wait::skip_immediately()
        })
    }

    fn execute(&self, ctx: &mut Context, mut offer: Offer) -> HandlerResult<StepDecision> {
        let record = SUBMISSION.get_required(ctx)?;
        if record.ticket.attempt != offer.attempt
            || !matches!(record.phase, Phase::AwaitingAdmission)
        {
            return Ok(StepDecision::dead_end());
        }
        let client = self.client.as_ref().expect("worker client");
        // Use a new RPC request ID per offer. A refusal must be evaluated again.
        let accepted =
            match client.invoke_rpc(&record.account, OFFER_DOCUMENT, record.ticket.clone()) {
                Ok(accepted) => accepted,
                Err(error) => {
                    if !matches!(error, SdkError::RpcLockConflict { .. }) {
                        tracing::warn!(account = record.account, %error, "could not offer ticket");
                    }
                    false
                }
            };
        if accepted {
            return Ok(StepDecision::go_to(&RecordAdmission, record.ticket.attempt));
        }
        offer.delay_secs = (offer.delay_secs * 2).clamp(3, 60);
        Ok(StepDecision::go_to(self, offer))
    }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Records admission when the same attempt is still waiting for it."
struct RecordAdmission;

impl Step for RecordAdmission {
    type Input = u64;

    fn options(&self) -> StepOptions<Self::Input> {
        durable_step().execute_lock(SUBMISSION.lock())
    }

    fn execute(&self, ctx: &mut Context, attempt: u64) -> HandlerResult<StepDecision> {
        let mut record = SUBMISSION.get_required(ctx)?;
        if record.ticket.attempt == attempt && matches!(record.phase, Phase::AwaitingAdmission) {
            record.phase = Phase::Admitted;
            SUBMISSION.set(ctx, record)?;
        }
        Ok(StepDecision::dead_end())
    }
}
