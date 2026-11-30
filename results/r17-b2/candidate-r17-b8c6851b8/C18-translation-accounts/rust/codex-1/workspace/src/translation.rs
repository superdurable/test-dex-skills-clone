use crate::{
    account::{OFFER_DOCUMENT, Offer, REMOVE_WAITING, ensure_account},
    model::{Document, Ticket, VENDOR_WINDOW, VendorResult, unix_micros},
};
use dex_sdk::*;
use reqwest::{Client as HttpClient, Url};
use serde::{Deserialize, Serialize};
use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::runtime::Runtime;

pub static DOCUMENT: LazyLock<Attribute<Document>> = LazyLock::new(|| Attribute::new("document"));
pub static JOB_STATE: LazyLock<Attribute<JobState>> = LazyLock::new(|| Attribute::new("job-state"));
pub const GRANT_LEASE: Rpc<String, bool> = Rpc::new("GrantLease");
pub const STOP_TRANSLATION: Rpc<String, JobState> = Rpc::new("StopTranslation");

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum JobState {
    AwaitingAdmission,
    Queued,
    Translating,
    Stopping,
    Translated { result: VendorResult },
    Failed { error: String },
    Stopped { result: Option<VendorResult> },
}

#[derive(Default)]
pub struct TranslationFlow {
    offer: OfferDocument,
    record_offer: RecordOffer,
    translate: TranslateDocument,
    settle: SettleCall,
    finish: FinishTranslation,
    withdraw: WithdrawDocument,
}

impl TranslationFlow {
    pub fn new(client: Arc<Client>, endpoint: Url, http: HttpClient, runtime: Runtime) -> Self {
        Self {
            offer: OfferDocument {
                client: Some(client.clone()),
            },
            translate: TranslateDocument {
                vendor: Some(Vendor {
                    endpoint,
                    http,
                    runtime,
                }),
            },
            withdraw: WithdrawDocument {
                client: Some(client),
            },
            ..Self::default()
        }
    }

    fn grant_lease(&self, ctx: &mut Context, run_id: String) -> HandlerResult<RpcResult<bool>> {
        if ctx.run_id() != run_id {
            return Ok(RpcResult::new(false));
        }
        match JOB_STATE.get_required(ctx)? {
            JobState::AwaitingAdmission | JobState::Queued => {
                JOB_STATE.set(ctx, JobState::Translating)?;
                Ok(RpcResult::new(true)
                    .cancel_step(&self.offer)
                    .cancel_step(&self.record_offer)
                    .then(StepMovement::to(
                        &self.translate,
                        DOCUMENT.get_required(ctx)?,
                    )))
            }
            JobState::Translating | JobState::Stopping => Ok(RpcResult::new(true)),
            _ => Ok(RpcResult::new(false)),
        }
    }

    fn stop_translation(
        &self,
        ctx: &mut Context,
        run_id: String,
    ) -> HandlerResult<RpcResult<JobState>> {
        if ctx.run_id() != run_id {
            return Err(HandlerError::new(
                "RunChanged",
                "translation run changed while stopping it",
            ));
        }
        match JOB_STATE.get_required(ctx)? {
            JobState::AwaitingAdmission => {
                // The admission Step resolves any uncertain offer before withdrawing.
                JOB_STATE.set(ctx, JobState::Stopping)?;
                Ok(RpcResult::new(JobState::Stopping))
            }
            JobState::Queued => {
                JOB_STATE.set(ctx, JobState::Stopping)?;
                Ok(RpcResult::new(JobState::Stopping).then(StepMovement::to(
                    &self.withdraw,
                    WithdrawInput { delayed: false },
                )))
            }
            JobState::Translating => {
                JOB_STATE.set(ctx, JobState::Stopping)?;
                Ok(RpcResult::new(JobState::Stopping))
            }
            other => Ok(RpcResult::new(other)),
        }
    }
}

impl Flow for TranslationFlow {
    type StartInput = OfferInput;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.offer)
            .and(&self.record_offer)
            .and(&self.translate)
            .and(&self.settle)
            .and(&self.finish)
            .and(&self.withdraw)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&DOCUMENT)
            .attribute(&JOB_STATE)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(GRANT_LEASE.lock(JOB_STATE.lock()), Self::grant_lease)
            .function(
                STOP_TRANSLATION.lock(JOB_STATE.lock()),
                Self::stop_translation,
            )
    }
}

pub fn start_translation(
    client: &Client,
    translation_number: &str,
    document: Document,
    request_id: String,
) -> SdkResult<String> {
    client.start_flow_with_options(
        &TranslationFlow::default(),
        translation_number,
        OfferInput {
            delayed: false,
            unresolved_request: None,
        },
        StartFlowOptions::new()
            .id_reuse_policy(IdReusePolicy::AllowIfNotRunning)
            .request_id(request_id)
            .ignore_already_started(true)
            .initial_attribute(&DOCUMENT, document)
            .initial_attribute(&JOB_STATE, JobState::AwaitingAdmission),
    )
}

fn ticket(ctx: &Context) -> Ticket {
    Ticket {
        translation_number: ctx.flow_id().to_owned(),
        run_id: ctx.run_id().to_owned(),
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OfferInput {
    delayed: bool,
    unresolved_request: Option<String>,
}

// dex:group group-id:admission group-label:"Admission"
// dex:explanation text:"Try the assigned account until it accepts this document."
#[derive(Default)]
struct OfferDocument {
    client: Option<Arc<Client>>,
}

impl Step for OfferDocument {
    type Input = OfferInput;

    fn wait_for(&self, _: &mut Context, input: OfferInput) -> HandlerResult<Wait> {
        if input.delayed {
            return Ok(Wait::until(Timer::by_duration(Duration::from_secs(5))));
        }
        Ok(Wait::skip_immediately())
    }

    fn execute(&self, ctx: &mut Context, input: OfferInput) -> HandlerResult<StepDecision> {
        let stopping = match JOB_STATE.get_required(ctx)? {
            JobState::AwaitingAdmission => false,
            JobState::Stopping => true,
            _ => return Ok(StepDecision::dead_end()),
        };
        if stopping && input.unresolved_request.is_none() {
            return Ok(StepDecision::go_to(
                &WithdrawDocument::default(),
                WithdrawInput { delayed: false },
            ));
        }
        let client = self.client.as_ref().expect("worker client");
        let account = DOCUMENT.get_required(ctx)?.account;
        // A different offer round needs a new request ID so that refusal is reconsidered.
        let request_id = input
            .unresolved_request
            .unwrap_or_else(|| format!("offer-{}-{}", ctx.run_id(), ctx.step_execution_id()));
        let response = client.describe_flow(ctx.flow_id()).and_then(|run| {
            if run.run_id != ctx.run_id() || run.status != FlowStatus::Running {
                return Ok(false);
            }
            // The Rust Context start time has whole-second precision.
            let offer = Offer {
                ticket: ticket(ctx),
                submitted_at: unix_micros(run.started_at),
                reconcile_only: stopping,
            };
            ensure_account(client, &account)?;
            client.invoke_rpc_with_options(
                &account,
                OFFER_DOCUMENT,
                offer,
                RpcInvokeOptions::new().request_id(request_id.clone()),
            )
        });
        let outcome = match response {
            Ok(true) => OfferOutcome::Accepted,
            Ok(false) => OfferOutcome::Refused,
            Err(error) => {
                tracing::warn!(account, %error, "admission will be retried");
                OfferOutcome::Unknown(request_id)
            }
        };
        Ok(StepDecision::go_to(&RecordOffer, outcome))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
enum OfferOutcome {
    Accepted,
    Refused,
    Unknown(String),
}

// dex:group group-id:admission group-label:"Admission"
// dex:explanation text:"Record account acceptance or schedule another durable admission attempt."
#[derive(Default)]
struct RecordOffer;

impl Step for RecordOffer {
    type Input = OfferOutcome;

    fn options(&self) -> StepOptions<OfferOutcome> {
        StepOptions::new().execute_lock(JOB_STATE.lock())
    }

    fn execute(&self, ctx: &mut Context, outcome: OfferOutcome) -> HandlerResult<StepDecision> {
        let stopping = match JOB_STATE.get_required(ctx)? {
            JobState::AwaitingAdmission => false,
            JobState::Stopping => true,
            _ => return Ok(StepDecision::dead_end()),
        };
        match outcome {
            OfferOutcome::Unknown(request_id) => Ok(StepDecision::go_to(
                &OfferDocument::default(),
                OfferInput {
                    delayed: true,
                    unresolved_request: Some(request_id),
                },
            )),
            _ if stopping => Ok(StepDecision::go_to(
                &WithdrawDocument::default(),
                WithdrawInput { delayed: false },
            )),
            OfferOutcome::Accepted => {
                JOB_STATE.set(ctx, JobState::Queued)?;
                Ok(StepDecision::dead_end())
            }
            OfferOutcome::Refused => Ok(StepDecision::go_to(
                &OfferDocument::default(),
                OfferInput {
                    delayed: true,
                    unresolved_request: None,
                },
            )),
        }
    }
}

struct Vendor {
    endpoint: Url,
    http: HttpClient,
    runtime: Runtime,
}

#[derive(Serialize)]
struct VendorRequest<'a> {
    idempotency_key: &'a str,
    #[serde(flatten)]
    document: Document,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
enum CallOutcome {
    Success(VendorResult),
    Rejected(String),
    Skipped,
}

// dex:group group-id:vendor group-label:"Vendor translation"
// dex:explanation text:"Translate the document using a stable vendor reference."
#[derive(Default)]
struct TranslateDocument {
    vendor: Option<Vendor>,
}

impl Step for TranslateDocument {
    type Input = Document;

    fn options(&self) -> StepOptions<Document> {
        let timeout = VENDOR_WINDOW + Duration::from_secs(120);
        StepOptions::new()
            .execute_method_timeout(timeout)
            .heartbeat_timeout(Duration::from_secs(90))
            .execute_durability(StepDurability::Sync)
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(5))
                    .maximum_attempts(3)
                    .total_duration(timeout * 3 + Duration::from_secs(60)),
            )
            .on_execute_failure_proceed_to(&SettleCall)
    }

    fn execute(&self, ctx: &mut Context, document: Document) -> HandlerResult<StepDecision> {
        if matches!(JOB_STATE.get_required(ctx)?, JobState::Stopping) {
            return Ok(StepDecision::go_to(
                &FinishTranslation,
                CallOutcome::Skipped,
            ));
        }

        let vendor = self.vendor.as_ref().expect("worker vendor");
        let key = ctx.flow_id().to_owned();
        let attempt = ctx.attempt();
        let request = VendorRequest {
            idempotency_key: &key,
            document,
        };
        let mut call = std::pin::pin!(vendor.send(request, attempt));
        let heartbeat_interval = Duration::from_secs(15);
        loop {
            // Keep the same HTTP future alive while recording each synchronous Dex heartbeat.
            let tick = vendor
                .runtime
                .block_on(async { tokio::time::timeout(heartbeat_interval, call.as_mut()).await });
            match tick {
                Ok(outcome) => return Ok(StepDecision::go_to(&FinishTranslation, outcome?)),
                Err(_) => ctx.record_heartbeat()?,
            }
        }
    }
}

impl Vendor {
    async fn send(&self, request: VendorRequest<'_>, attempt: u32) -> HandlerResult<CallOutcome> {
        let response = self
            .http
            .post(self.endpoint.clone())
            .json(&request)
            .send()
            .await
            .map_err(|error| HandlerError::new("VendorTransport", error.to_string()))?;
        let status = response.status();
        if status.is_success() {
            let result: VendorResult = response
                .json()
                .await
                .map_err(|error| HandlerError::new("VendorResponse", error.to_string()))?;
            if result.submission_number != request.document.submission_number
                || result.target_language != request.document.target_language
                || result.status != "translated"
            {
                return Err(HandlerError::new(
                    "VendorResponse",
                    "response did not match translation request",
                ));
            }
            return Ok(CallOutcome::Success(result));
        }
        // After a previous ambiguous attempt a rejection cannot settle that earlier call.
        if attempt == 1 && status.is_client_error() && !matches!(status.as_u16(), 408 | 429) {
            return Ok(CallOutcome::Rejected(format!(
                "vendor rejected the translation (HTTP {status})"
            )));
        }
        Err(HandlerError::new(
            "VendorResponse",
            format!("vendor returned HTTP {status}"),
        ))
    }
}

// dex:group group-id:vendor group-label:"Vendor translation"
// dex:explanation text:"Keep the lease until a vendor call with an uncertain result must have settled."
#[derive(Default)]
struct SettleCall;

impl Step for SettleCall {
    type Input = Document;

    fn wait_for(&self, _: &mut Context, _: Document) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(VENDOR_WINDOW)))
    }

    fn execute(&self, _: &mut Context, _: Document) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(
            &FinishTranslation,
            CallOutcome::Rejected("vendor result remained unknown after retries".to_owned()),
        ))
    }
}

// dex:group group-id:vendor group-label:"Vendor translation"
// dex:explanation text:"Record the vendor outcome or honor a stop request before ending the translation run."
#[derive(Default)]
struct FinishTranslation;

impl Step for FinishTranslation {
    type Input = CallOutcome;

    fn options(&self) -> StepOptions<CallOutcome> {
        StepOptions::new().execute_lock(JOB_STATE.lock())
    }

    fn execute(&self, ctx: &mut Context, outcome: CallOutcome) -> HandlerResult<StepDecision> {
        if matches!(JOB_STATE.get_required(ctx)?, JobState::Stopping) {
            let result = match outcome {
                CallOutcome::Success(result) => Some(result),
                _ => None,
            };
            JOB_STATE.set(ctx, JobState::Stopped { result })?;
            return Ok(StepDecision::force_complete(()));
        }
        match outcome {
            CallOutcome::Success(result) => {
                JOB_STATE.set(ctx, JobState::Translated { result })?;
                Ok(StepDecision::force_complete(()))
            }
            CallOutcome::Rejected(error) => {
                JOB_STATE.set(
                    ctx,
                    JobState::Failed {
                        error: error.clone(),
                    },
                )?;
                Ok(StepDecision::force_fail(error))
            }
            CallOutcome::Skipped => Err(HandlerError::new(
                "InvalidState",
                "translation skipped without a stop request",
            )),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct WithdrawInput {
    delayed: bool,
}

// dex:group group-id:withdraw group-label:"Stop before translation"
// dex:explanation text:"Remove a stopped document from the account queue before ending its run."
#[derive(Default)]
struct WithdrawDocument {
    client: Option<Arc<Client>>,
}

impl Step for WithdrawDocument {
    type Input = WithdrawInput;

    fn wait_for(&self, _: &mut Context, input: WithdrawInput) -> HandlerResult<Wait> {
        if input.delayed {
            return Ok(Wait::until(Timer::by_duration(Duration::from_secs(5))));
        }
        Ok(Wait::skip_immediately())
    }

    fn execute(&self, ctx: &mut Context, _: WithdrawInput) -> HandlerResult<StepDecision> {
        let client = self.client.as_ref().expect("worker client");
        let account = DOCUMENT.get_required(ctx)?.account;
        let response = ensure_account(client, &account)
            .and_then(|_| client.invoke_rpc(&account, REMOVE_WAITING, ticket(ctx)));
        if let Err(error) = response {
            tracing::warn!(account, %error, "queue removal will be retried");
            return Ok(StepDecision::go_to(self, WithdrawInput { delayed: true }));
        }
        Ok(StepDecision::go_to(
            &FinishTranslation,
            CallOutcome::Skipped,
        ))
    }
}
