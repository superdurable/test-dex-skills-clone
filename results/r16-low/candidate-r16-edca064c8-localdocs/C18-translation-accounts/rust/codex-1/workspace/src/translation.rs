use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::*;
use serde::{Deserialize, Serialize};

use crate::model::{Document, Outcome, Ticket, VENDOR_LIMIT, VendorResult, durable_step};

pub static JOB: LazyLock<Attribute<Job>> = LazyLock::new(|| Attribute::new("translation-job"));
pub static JOB_OUTCOME: LazyLock<Attribute<Outcome>> =
    LazyLock::new(|| Attribute::new("translation-outcome"));
pub static STOP_REQUESTED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("stop-requested"));
pub const STOP_TRANSLATION: Rpc<(), bool> = Rpc::new("StopTranslation");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Job {
    pub ticket: Ticket,
    pub account: String,
    pub document: Document,
}

pub struct Vendor {
    pub endpoint: reqwest::Url,
    pub http: reqwest::blocking::Client,
}

pub struct TranslationFlow {
    authorize: AuthorizeTranslation,
    translate: TranslateDocument,
    settle_unknown: SettleUnknownVendorCall,
    finish: FinishTranslation,
}

impl TranslationFlow {
    pub fn new(vendor: Option<Vendor>) -> Self {
        Self {
            authorize: AuthorizeTranslation,
            translate: TranslateDocument { vendor },
            settle_unknown: SettleUnknownVendorCall,
            finish: FinishTranslation,
        }
    }

    fn stop_translation(&self, ctx: &mut Context) -> HandlerResult<RpcResult<bool>> {
        if JOB_OUTCOME.get(ctx)?.is_some() {
            return Ok(RpcResult::new(false));
        }
        STOP_REQUESTED.set(ctx, true)?;
        Ok(RpcResult::new(true))
    }
}

impl Flow for TranslationFlow {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.authorize)
            .and(&self.translate)
            .and(&self.settle_unknown)
            .and(&self.finish)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&*JOB)
            .attribute(&*JOB_OUTCOME)
            .attribute(&*STOP_REQUESTED)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function_without_input(
            STOP_TRANSLATION.lock(STOP_REQUESTED.lock()),
            Self::stop_translation,
        )
    }
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Checks for an operator stop before authorizing the vendor call."
struct AuthorizeTranslation;

impl Step for AuthorizeTranslation {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        durable_step().execute_lock(STOP_REQUESTED.lock())
    }

    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        if STOP_REQUESTED.get(ctx)?.unwrap_or(false) {
            return Ok(StepDecision::go_to(
                &FinishTranslation,
                Outcome::Stopped {
                    vendor_result: None,
                },
            ));
        }
        Ok(StepDecision::go_to(&TranslateDocument { vendor: None }, ()))
    }
}

#[derive(Serialize)]
struct VendorRequest<'a> {
    idempotency_key: String,
    account: &'a str,
    submission_number: &'a str,
    #[serde(flatten)]
    document: &'a Document,
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Calls the vendor with the stable translation number as its idempotency key."
struct TranslateDocument {
    vendor: Option<Vendor>,
}

impl Step for TranslateDocument {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        let method_timeout = VENDOR_LIMIT + Duration::from_secs(120);
        StepOptions::new()
            .execute_method_timeout(method_timeout)
            .heartbeat_timeout(method_timeout)
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(4)
                    .total_duration(method_timeout * 4 + Duration::from_secs(300)),
            )
            .on_execute_failure_proceed_to(&SettleUnknownVendorCall)
    }

    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let job = JOB.get_required(ctx)?;
        let vendor = self.vendor.as_ref().expect("worker vendor");
        let response = vendor
            .http
            .post(vendor.endpoint.clone())
            .json(&VendorRequest {
                idempotency_key: job.ticket.translation_number(),
                account: &job.account,
                submission_number: &job.ticket.submission_number,
                document: &job.document,
            })
            .send()
            .map_err(HandlerError::from_error)?;
        let status = response.status();
        if status.is_client_error() && !matches!(status.as_u16(), 408 | 425 | 429) {
            return Ok(StepDecision::go_to(
                &FinishTranslation,
                Outcome::Failed {
                    reason: format!("Vendor rejected the translation with HTTP {status}"),
                },
            ));
        }
        let result: VendorResult = response
            .error_for_status()
            .and_then(reqwest::blocking::Response::json)
            .map_err(HandlerError::from_error)?;
        if result.submission_number != job.ticket.submission_number
            || result.target_language != job.document.target_language
            || result.status != "translated"
            || result.vendor_job_id.is_empty()
        {
            return Err(HandlerError::new(
                "InvalidVendorResult",
                "Vendor response did not match the translation",
            ));
        }
        Ok(StepDecision::go_to(
            &FinishTranslation,
            Outcome::Translated {
                vendor_result: result,
            },
        ))
    }
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Waits out any possibly outstanding vendor request after retries are exhausted."
struct SettleUnknownVendorCall;

impl Step for SettleUnknownVendorCall {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        durable_step()
    }

    fn wait_for(&self, _: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(VENDOR_LIMIT)))
    }

    fn execute(&self, _: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(
            &FinishTranslation,
            Outcome::Failed {
                reason: "Vendor call did not return a confirmed result after retries".into(),
            },
        ))
    }
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Records the job result and settles any operator stop request."
struct FinishTranslation;

impl Step for FinishTranslation {
    type Input = Outcome;

    fn options(&self) -> StepOptions<Self::Input> {
        durable_step().execute_lock(STOP_REQUESTED.lock())
    }

    fn execute(&self, ctx: &mut Context, outcome: Outcome) -> HandlerResult<StepDecision> {
        let outcome = if STOP_REQUESTED.get(ctx)?.unwrap_or(false) {
            let vendor_result = match outcome {
                Outcome::Translated { vendor_result } => Some(vendor_result),
                Outcome::Stopped { vendor_result } => vendor_result,
                Outcome::Failed { .. } => None,
            };
            Outcome::Stopped { vendor_result }
        } else {
            outcome
        };
        JOB_OUTCOME.set(ctx, outcome.clone())?;
        Ok(StepDecision::force_complete(outcome))
    }
}
