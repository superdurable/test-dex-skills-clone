use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};

use dex_sdk::{
    Attribute, Client, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, RetryPolicy,
    Rpc, RpcInvokeOptions, RpcList, RpcResult, SdkError, StartFlowOptions, Step, StepDecision,
    StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::account::{
    Admission, CHECK_RESERVATION, CLAIM_RESERVATION, JobRun, OFFER_TRANSLATION, Offer,
    RELEASE_RESERVATION, ensure_account,
};

pub const VENDOR_MAX_DURATION: Duration = Duration::from_secs(6 * 3600);
const VENDOR_HTTP_TIMEOUT: Duration = Duration::from_secs(6 * 3600 + 30);
const VENDOR_STEP_TIMEOUT: Duration = Duration::from_secs(6 * 3600 + 60);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Document {
    pub submission_number: String,
    pub account: String,
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct VendorReceipt {
    vendor_job_id: String,
    submission_number: String,
    target_language: String,
    status: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum TranslationStatus {
    AwaitingAdmission,
    Waiting,
    Translating,
    Stopping,
    Stopped,
    Failed { error: String },
    Translated { receipt: VendorReceipt },
}

impl TranslationStatus {
    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Stopped | Self::Failed { .. } | Self::Translated { .. }
        )
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub enum Settlement {
    StoppedBeforeStart,
    Failed(String),
    Translated(VendorReceipt),
}

pub static DOCUMENT: LazyLock<Attribute<Document>> = LazyLock::new(|| Attribute::new("document"));
pub static STATUS: LazyLock<Attribute<TranslationStatus>> =
    LazyLock::new(|| Attribute::new("translation-status"));
pub static STOP_REQUESTED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("stop-requested"));
pub const STOP_TRANSLATION: Rpc<String, bool> = Rpc::new("StopTranslation");

pub struct TranslationFlow {
    offer: OfferDocument,
    wait: AwaitReservation,
    claim: ClaimAccountSlot,
    authorize: AuthorizeTranslation,
    translate: TranslateDocument,
    settle_unknown: WaitForVendorSettlement,
    release: ReleaseAccountSlot,
    record: RecordTranslationOutcome,
}

impl TranslationFlow {
    pub fn new(client: Option<Arc<Client>>, vendor: Option<Arc<Vendor>>) -> Self {
        Self {
            offer: OfferDocument {
                client: client.clone(),
            },
            wait: AwaitReservation {
                client: client.clone(),
            },
            claim: ClaimAccountSlot {
                client: client.clone(),
            },
            authorize: AuthorizeTranslation,
            translate: TranslateDocument { vendor },
            settle_unknown: WaitForVendorSettlement,
            release: ReleaseAccountSlot { client },
            record: RecordTranslationOutcome,
        }
    }

    fn stop(&self, ctx: &mut Context, expected_run: String) -> HandlerResult<RpcResult<bool>> {
        if ctx.run_id() != expected_run || STATUS.get_required(ctx)?.is_terminal() {
            return Ok(RpcResult::new(false));
        }
        STOP_REQUESTED.set(ctx, true)?;
        Ok(RpcResult::new(true))
    }
}

impl Flow for TranslationFlow {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, ()> {
        StepList::start(&self.offer)
            .and(&self.wait)
            .and(&self.claim)
            .and(&self.authorize)
            .and(&self.translate)
            .and(&self.settle_unknown)
            .and(&self.release)
            .and(&self.record)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&DOCUMENT)
            .attribute(&STATUS)
            .attribute(&STOP_REQUESTED)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function(STOP_TRANSLATION.lock(STOP_REQUESTED.lock()), Self::stop)
    }
}

pub fn start_options(document: Document, request_id: &str) -> StartFlowOptions {
    StartFlowOptions::new()
        .request_id(request_id)
        .ignore_already_started(true)
        .initial_attribute(&DOCUMENT, document)
        .initial_attribute(&STATUS, TranslationStatus::AwaitingAdmission)
}

fn admission_delay(ctx: &Context) -> Duration {
    // Spread periodic offers and reservation reads across a few timer ticks.
    let suffix = ctx.flow_id().bytes().last().unwrap_or_default();
    Duration::from_secs(2 + u64::from(suffix % 4))
}

fn offer_account(client: &Client, ctx: &Context, account: &str) -> Result<Admission, SdkError> {
    let offer = Offer {
        job: JobRun::current(ctx),
        submitted_at: ctx.flow_started_at(),
    };
    let options = RpcInvokeOptions::new().request_id(format!(
        "offer:{}:{}",
        ctx.run_id(),
        ctx.step_execution_id()
    ));
    let attempt = || {
        client.invoke_rpc_with_options(account, OFFER_TRANSLATION, offer.clone(), options.clone())
    };
    match attempt() {
        Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => {
            ensure_account(client, account)?;
            attempt()
        }
        other => other,
    }
}

// dex:group group-id:admission group-label:"Account admission"
// dex:explanation text:"Offers the durable submission to its customer’s account until it is admitted or stopped."
struct OfferDocument {
    client: Option<Arc<Client>>,
}

impl Step for OfferDocument {
    type Input = ();

    fn wait_for(&self, ctx: &mut Context, _: ()) -> HandlerResult<Wait> {
        if ctx.from_step_execution_id().is_empty() {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::until(Timer::by_duration(admission_delay(ctx))))
    }

    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        if STOP_REQUESTED.get(ctx)?.unwrap_or(false) {
            return Ok(StepDecision::go_to(
                &ReleaseAccountSlot { client: None },
                Settlement::StoppedBeforeStart,
            ));
        }
        let document = DOCUMENT.get_required(ctx)?;
        let client = self
            .client
            .as_deref()
            .ok_or_else(crate::missing_worker_dependency)?;
        match offer_account(client, ctx, &document.account) {
            Ok(Admission::Reserved | Admission::Ready) => {
                return Ok(StepDecision::go_to(&ClaimAccountSlot { client: None }, ()));
            }
            Ok(Admission::Waiting) => {
                STATUS.set(ctx, TranslationStatus::Waiting)?;
                return Ok(StepDecision::go_to(&AwaitReservation { client: None }, ()));
            }
            Ok(Admission::Full | Admission::IntakeClosed | Admission::Absent) => {}
            Err(error) if crate::retryable(&error) => {
                tracing::debug!(flow_id = ctx.flow_id(), %error, "Offer will be retried");
            }
            Err(error) => return Err(HandlerError::from_error(error)),
        }
        Ok(StepDecision::go_to(&OfferDocument { client: None }, ()))
    }
}

// dex:group group-id:admission group-label:"Account admission"
// dex:explanation text:"Waits durably for the account to promote this document from its waiting list."
struct AwaitReservation {
    client: Option<Arc<Client>>,
}

impl Step for AwaitReservation {
    type Input = ();

    fn wait_for(&self, ctx: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(admission_delay(ctx))))
    }

    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        if STOP_REQUESTED.get(ctx)?.unwrap_or(false) {
            return Ok(StepDecision::go_to(
                &ReleaseAccountSlot { client: None },
                Settlement::StoppedBeforeStart,
            ));
        }
        let client = self
            .client
            .as_deref()
            .ok_or_else(crate::missing_worker_dependency)?;
        let document = DOCUMENT.get_required(ctx)?;
        match client.invoke_rpc(&document.account, CHECK_RESERVATION, JobRun::current(ctx)) {
            Ok(Admission::Reserved | Admission::Ready) => {
                return Ok(StepDecision::go_to(&ClaimAccountSlot { client: None }, ()));
            }
            Ok(Admission::Absent)
            | Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => {
                STATUS.set(ctx, TranslationStatus::AwaitingAdmission)?;
                return Ok(StepDecision::go_to(&OfferDocument { client: None }, ()));
            }
            Ok(_) => {}
            Err(error) if crate::retryable(&error) => {
                tracing::debug!(flow_id = ctx.flow_id(), %error, "Reservation check will be retried");
            }
            Err(error) => return Err(HandlerError::from_error(error)),
        }
        Ok(StepDecision::go_to(&AwaitReservation { client: None }, ()))
    }
}

// dex:group group-id:admission group-label:"Account admission"
// dex:explanation text:"Claims capacity under the same account lock that closes intake."
struct ClaimAccountSlot {
    client: Option<Arc<Client>>,
}

impl Step for ClaimAccountSlot {
    type Input = ();

    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        if STOP_REQUESTED.get(ctx)?.unwrap_or(false) {
            return Ok(StepDecision::go_to(
                &ReleaseAccountSlot { client: None },
                Settlement::StoppedBeforeStart,
            ));
        }
        let document = DOCUMENT.get_required(ctx)?;
        let client = self
            .client
            .as_deref()
            .ok_or_else(crate::missing_worker_dependency)?;
        match client.invoke_rpc(&document.account, CLAIM_RESERVATION, JobRun::current(ctx)) {
            Ok(Admission::Reserved) => return Ok(StepDecision::go_to(&AuthorizeTranslation, ())),
            Ok(_) => {}
            Err(error) if crate::retryable(&error) => {
                tracing::debug!(flow_id = ctx.flow_id(), %error, "Slot claim will be retried");
            }
            Err(error) => return Err(HandlerError::from_error(error)),
        }
        STATUS.set(ctx, TranslationStatus::Waiting)?;
        Ok(StepDecision::go_to(&AwaitReservation { client: None }, ()))
    }
}

// dex:group group-id:translation group-label:"Vendor translation"
// dex:explanation text:"Checks for a stop before authorizing the reserved vendor call."
struct AuthorizeTranslation;

impl Step for AuthorizeTranslation {
    type Input = ();

    fn options(&self) -> StepOptions<()> {
        StepOptions::new().execute_lock(STOP_REQUESTED.lock())
    }

    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        if STOP_REQUESTED.get(ctx)?.unwrap_or(false) {
            return Ok(StepDecision::go_to(
                &ReleaseAccountSlot { client: None },
                Settlement::StoppedBeforeStart,
            ));
        }
        STATUS.set(ctx, TranslationStatus::Translating)?;
        Ok(StepDecision::go_to(&TranslateDocument { vendor: None }, ()))
    }
}

pub struct Vendor {
    endpoint: reqwest::Url,
    http: reqwest::Client,
    runtime: tokio::runtime::Handle,
}

impl Vendor {
    pub fn new(base: &str, runtime: tokio::runtime::Handle) -> anyhow::Result<Self> {
        let endpoint = reqwest::Url::parse(&format!(
            "{}/vendor/translations",
            base.trim_end_matches('/')
        ))?;
        anyhow::ensure!(
            matches!(endpoint.scheme(), "http" | "https"),
            "vendor URL must use HTTP or HTTPS"
        );
        Ok(Self {
            endpoint,
            http: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(15))
                .timeout(VENDOR_HTTP_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            runtime,
        })
    }

    async fn translate(&self, reference: &str, document: Document) -> HandlerResult<Settlement> {
        #[derive(Serialize)]
        struct VendorRequest<'a> {
            idempotency_key: &'a str,
            #[serde(flatten)]
            document: Document,
        }

        let response = self
            .http
            .post(self.endpoint.clone())
            .json(&VendorRequest {
                idempotency_key: reference,
                document,
            })
            .send()
            .await
            .map_err(HandlerError::from_error)?;
        let status = response.status();
        if status.is_client_error() && !matches!(status.as_u16(), 408 | 429) {
            return Ok(Settlement::Failed(format!(
                "Vendor rejected the translation (HTTP {status})"
            )));
        }
        if status != reqwest::StatusCode::OK {
            return Err(HandlerError::new(
                "VendorUnconfirmed",
                format!("Vendor returned HTTP {status}"),
            ));
        }
        let receipt: VendorReceipt = response.json().await.map_err(HandlerError::from_error)?;
        Ok(Settlement::Translated(receipt))
    }
}

// dex:group group-id:translation group-label:"Vendor translation"
// dex:explanation text:"Calls the vendor with the same translation reference on every attempt."
struct TranslateDocument {
    vendor: Option<Arc<Vendor>>,
}

impl Step for TranslateDocument {
    type Input = ();

    fn options(&self) -> StepOptions<()> {
        StepOptions::new()
            .execute_method_timeout(VENDOR_STEP_TIMEOUT)
            .heartbeat_timeout(Duration::from_secs(60))
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(3)
                    .total_duration(Duration::from_secs(19 * 3600)),
            )
            .on_execute_failure_proceed_to(&WaitForVendorSettlement)
    }

    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        if STOP_REQUESTED.get(ctx)?.unwrap_or(false) {
            // All attempts reuse the first snapshot. If it says stopped,
            // none of them sent a vendor request.
            return Ok(StepDecision::go_to(
                &ReleaseAccountSlot { client: None },
                Settlement::StoppedBeforeStart,
            ));
        }
        let vendor = self
            .vendor
            .as_deref()
            .ok_or_else(crate::missing_worker_dependency)?;
        let reference = ctx.flow_id().to_owned();
        let document = DOCUMENT.get_required(ctx)?;
        let mut request = std::pin::pin!(vendor.translate(&reference, document));
        loop {
            if ctx.is_cancelled() {
                return Ok(StepDecision::dead_end());
            }
            match vendor.runtime.block_on(async {
                tokio::time::timeout(Duration::from_secs(10), request.as_mut()).await
            }) {
                Ok(result) => {
                    return Ok(StepDecision::go_to(
                        &ReleaseAccountSlot { client: None },
                        result?,
                    ));
                }
                Err(_) => ctx.record_heartbeat()?,
            }
        }
    }
}

// dex:group group-id:translation group-label:"Vendor translation"
// dex:explanation text:"Holds capacity until an unconfirmed vendor request has had time to finish."
struct WaitForVendorSettlement;

impl Step for WaitForVendorSettlement {
    type Input = ();

    fn wait_for(&self, _: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(VENDOR_MAX_DURATION)))
    }

    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let error = ctx
            .recovery_error()
            .map(|error| format!("{}: {}", error.error_type(), error.detail()))
            .unwrap_or_else(|| "Vendor outcome could not be confirmed".to_owned());
        Ok(StepDecision::go_to(
            &ReleaseAccountSlot { client: None },
            Settlement::Failed(error),
        ))
    }
}

// dex:group group-id:settlement group-label:"Translation outcome"
// dex:explanation text:"Idempotently releases the account’s queue entry or running slot."
struct ReleaseAccountSlot {
    client: Option<Arc<Client>>,
}

impl Step for ReleaseAccountSlot {
    type Input = Settlement;

    fn wait_for(&self, ctx: &mut Context, _: Settlement) -> HandlerResult<Wait> {
        if ctx
            .from_step_execution_id()
            .starts_with("ReleaseAccountSlot")
        {
            return Ok(Wait::until(Timer::by_duration(admission_delay(ctx))));
        }
        Ok(Wait::skip_immediately())
    }

    fn execute(&self, ctx: &mut Context, settlement: Settlement) -> HandlerResult<StepDecision> {
        let client = self
            .client
            .as_deref()
            .ok_or_else(crate::missing_worker_dependency)?;
        let document = DOCUMENT.get_required(ctx)?;
        match client.invoke_rpc(&document.account, RELEASE_RESERVATION, JobRun::current(ctx)) {
            Ok(())
            | Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => {}
            Err(error) if crate::retryable(&error) => {
                tracing::debug!(flow_id = ctx.flow_id(), %error, "Reservation release will be retried");
                return Ok(StepDecision::go_to(
                    &ReleaseAccountSlot { client: None },
                    settlement,
                ));
            }
            Err(error) => return Err(HandlerError::from_error(error)),
        }
        Ok(StepDecision::go_to(&RecordTranslationOutcome, settlement))
    }
}

// dex:group group-id:settlement group-label:"Translation outcome"
// dex:explanation text:"Records the final receipt, failure, or operator stop against the translation number."
struct RecordTranslationOutcome;

impl Step for RecordTranslationOutcome {
    type Input = Settlement;

    fn options(&self) -> StepOptions<Settlement> {
        StepOptions::new().execute_lock(STOP_REQUESTED.lock())
    }

    fn execute(&self, ctx: &mut Context, settlement: Settlement) -> HandlerResult<StepDecision> {
        if STOP_REQUESTED.get(ctx)?.unwrap_or(false)
            || matches!(settlement, Settlement::StoppedBeforeStart)
        {
            STATUS.set(ctx, TranslationStatus::Stopped)?;
            return Ok(StepDecision::graceful_complete(()));
        }
        match settlement {
            Settlement::Translated(receipt) => {
                STATUS.set(
                    ctx,
                    TranslationStatus::Translated {
                        receipt: receipt.clone(),
                    },
                )?;
                Ok(StepDecision::graceful_complete(receipt))
            }
            Settlement::Failed(error) => {
                STATUS.set(
                    ctx,
                    TranslationStatus::Failed {
                        error: error.clone(),
                    },
                )?;
                Ok(StepDecision::force_fail(error))
            }
            Settlement::StoppedBeforeStart => unreachable!("already handled stop"),
        }
    }
}
