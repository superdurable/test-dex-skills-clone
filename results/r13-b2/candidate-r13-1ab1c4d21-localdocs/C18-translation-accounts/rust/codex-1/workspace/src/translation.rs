use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};

use dex_sdk::{
    Attribute, Client, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, RetryPolicy,
    Rpc, RpcInvokeOptions, RpcList, RpcResult, SdkError, SdkResult, StartFlowOptions, Step,
    StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, WaitForFailurePolicy,
};
use serde::{Deserialize, Serialize};

use crate::{
    account::{self, Admission, Offer, Ticket},
    submission::Work,
};

const VENDOR_LIMIT: Duration = Duration::from_secs(6 * 60 * 60);
const HTTP_TIMEOUT: Duration = VENDOR_LIMIT.saturating_add(Duration::from_secs(30));
const STEP_TIMEOUT: Duration = HTTP_TIMEOUT.saturating_add(Duration::from_secs(90));

pub static WORK: LazyLock<Attribute<Work>> = LazyLock::new(|| Attribute::new("translation-work"));
pub static PROGRESS: LazyLock<Attribute<Progress>> =
    LazyLock::new(|| Attribute::new("translation-progress"));
pub static STOP_REQUESTED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("stop-requested"));

pub const STOP: Rpc<(), Action> = Rpc::new("StopTranslation");
pub const RETRY: Rpc<(), Action> = Rpc::new("RetryTranslation");

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    AlreadyFinished,
    StopRequested,
    AlreadySucceeded,
    AttemptActive,
    RetryStarted,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    PendingAccount,
    Waiting,
    AccountFull,
    AccountDraining,
    AccountPaused,
    Translating,
    Settling,
    Succeeded,
    Failed,
    Stopped,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Progress {
    pub attempt: u64,
    pub state: State,
    pub vendor_result: Option<VendorResult>,
    pub error: Option<String>,
}

impl Progress {
    fn new(attempt: u64, state: State) -> Self {
        Self {
            attempt,
            state,
            vendor_result: None,
            error: None,
        }
    }

    fn terminal(&self) -> bool {
        matches!(
            self.state,
            State::Succeeded | State::Failed | State::Stopped
        )
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct VendorResult {
    vendor_job_id: String,
    submission_number: String,
    target_language: String,
    status: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct AdmissionPoll {
    attempt: u64,
    queued: bool,
    delay_seconds: u64,
}

impl AdmissionPoll {
    fn new(attempt: u64) -> Self {
        Self {
            attempt,
            queued: false,
            delay_seconds: 0,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Settlement {
    attempt: u64,
    vendor_result: Option<VendorResult>,
    error: Option<String>,
}

#[derive(Clone)]
pub struct Vendor {
    http: reqwest::Client,
    endpoint: reqwest::Url,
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
            "vendor URL must be HTTP(S)"
        );
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            http,
            endpoint,
            runtime,
        })
    }

    fn translate(
        &self,
        context: &mut Context,
        work: &Work,
        attempt: u64,
    ) -> HandlerResult<Settlement> {
        #[derive(Serialize)]
        struct VendorRequest<'a> {
            idempotency_key: &'a str,
            account: &'a str,
            submission_number: &'a str,
            customer_id: &'a str,
            document_name: &'a str,
            target_language: &'a str,
        }

        let body = VendorRequest {
            idempotency_key: &work.receipt.translation_number,
            account: &work.receipt.account,
            submission_number: &work.receipt.submission_number,
            customer_id: &work.document.customer_id,
            document_name: &work.document.document_name,
            target_language: &work.document.target_language,
        };
        let request = self.http.post(self.endpoint.clone()).json(&body);
        let call = async {
            let response = request.send().await?;
            let status = response.status();
            if status.is_server_error() {
                // A gateway failure may leave the vendor request running.
                response.error_for_status_ref()?;
            }
            if !status.is_success() {
                return Ok(Settlement {
                    attempt,
                    vendor_result: None,
                    error: Some(format!("vendor returned HTTP {status}")),
                });
            }
            let vendor_result: VendorResult = response.json().await?;
            let accepted = vendor_result.submission_number == work.receipt.submission_number
                && vendor_result.target_language == work.document.target_language
                && vendor_result.status == "translated";
            Ok::<_, reqwest::Error>(Settlement {
                attempt,
                vendor_result: accepted.then_some(vendor_result),
                error: (!accepted).then(|| String::from("unexpected vendor result")),
            })
        };
        let mut call = std::pin::pin!(call);

        loop {
            if context.is_cancelled() {
                return Err(HandlerError::new(
                    "VendorCallInterrupted",
                    "vendor result is unknown",
                ));
            }
            let result = self.runtime.block_on(async {
                tokio::select! {
                    result = &mut call => Some(result),
                    _ = tokio::time::sleep(Duration::from_secs(5)) => None,
                }
            });
            if let Some(result) = result {
                return result.map_err(HandlerError::from_error);
            }
            context.record_heartbeat()?;
        }
    }
}

#[derive(Default)]
pub struct TranslationFlow {
    begin: BeginTranslation,
    acquire: AcquirePermit,
    vendor: TranslateDocument,
    uncertain: AwaitVendorSettlement,
    release: ReleasePermit,
    finish: RecordTranslationOutcome,
}

impl TranslationFlow {
    pub fn new(client: Arc<Client>, vendor: Vendor) -> Self {
        Self {
            acquire: AcquirePermit {
                client: Some(Arc::clone(&client)),
            },
            vendor: TranslateDocument {
                vendor: Some(vendor),
            },
            release: ReleasePermit {
                client: Some(client),
            },
            ..Self::default()
        }
    }

    fn stop(&self, context: &mut Context) -> HandlerResult<RpcResult<Action>> {
        let progress = PROGRESS.get_required(context)?;
        if progress.terminal() {
            return Ok(RpcResult::new(Action::AlreadyFinished));
        }
        STOP_REQUESTED.set(context, true)?;
        Ok(RpcResult::new(Action::StopRequested))
    }

    fn retry(&self, context: &mut Context) -> HandlerResult<RpcResult<Action>> {
        let progress = PROGRESS.get_required(context)?;
        match progress.state {
            State::Succeeded => return Ok(RpcResult::new(Action::AlreadySucceeded)),
            State::Failed | State::Stopped => {}
            _ => return Ok(RpcResult::new(Action::AttemptActive)),
        }
        let attempt = progress.attempt + 1;
        PROGRESS.set(context, Progress::new(attempt, State::PendingAccount))?;
        STOP_REQUESTED.set(context, false)?;
        Ok(RpcResult::new(Action::RetryStarted)
            .then(StepMovement::to(&self.acquire, AdmissionPoll::new(attempt))))
    }
}

impl Flow for TranslationFlow {
    type StartInput = Work;

    fn steps(&self) -> StepList<'_, Work> {
        StepList::start(&self.begin)
            .and(&self.acquire)
            .and(&self.vendor)
            .and(&self.uncertain)
            .and(&self.release)
            .and(&self.finish)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&WORK)
            .attribute(&PROGRESS)
            .attribute(&STOP_REQUESTED)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function_without_input(STOP.lock(STOP_REQUESTED.lock()), Self::stop)
            .function_without_input(RETRY.lock(STOP_REQUESTED.lock()), Self::retry)
    }
}

// dex:group group-id:admission group-label:"Account admission"
// dex:explanation text:"Begins the first attempt under the translation's own number."
#[derive(Default)]
struct BeginTranslation;

impl Step for BeginTranslation {
    type Input = Work;

    fn options(&self) -> StepOptions<Work> {
        StepOptions::new().on_execute_failure_proceed_to(&BeginTranslation)
    }

    fn execute(&self, _: &mut Context, _: Work) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(
            &AcquirePermit::default(),
            AdmissionPoll::new(1),
        ))
    }
}

// dex:group group-id:admission group-label:"Account admission"
// dex:explanation text:"Waits durably until the customer's account grants a translation slot."
#[derive(Default)]
struct AcquirePermit {
    client: Option<Arc<Client>>,
}

impl Step for AcquirePermit {
    type Input = AdmissionPoll;

    fn options(&self) -> StepOptions<AdmissionPoll> {
        StepOptions::new()
            .wait_for_failure(WaitForFailurePolicy::Proceed)
            .on_execute_failure_proceed_to(&AcquirePermit::default())
    }

    fn wait_for(&self, _: &mut Context, poll: AdmissionPoll) -> HandlerResult<Wait> {
        if poll.delay_seconds == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::until(Timer::by_duration(Duration::from_secs(
            poll.delay_seconds,
        ))))
    }

    fn execute(
        &self,
        context: &mut Context,
        mut poll: AdmissionPoll,
    ) -> HandlerResult<StepDecision> {
        if STOP_REQUESTED.get_required(context)? {
            return Ok(StepDecision::go_to(
                &ReleasePermit::default(),
                Settlement {
                    attempt: poll.attempt,
                    vendor_result: None,
                    error: None,
                },
            ));
        }
        if context.is_cancelled() {
            return Ok(StepDecision::dead_end());
        }
        let work = WORK.get_required(context)?;
        let client = self.client.as_deref().expect("worker Client");
        let offer = Offer {
            ticket: ticket(context, poll.attempt),
            join: !poll.queued,
        };
        let options = RpcInvokeOptions::new().request_id(format!(
            "offer-{}-{}",
            context.flow_id(),
            context.step_execution_id()
        ));
        let result = (|| {
            if poll.queued
                && let Some(admission) =
                    account::queued_admission(client, &work.receipt.account, &offer.ticket)?
            {
                return Ok(admission);
            }
            client.invoke_rpc_with_options(&work.receipt.account, account::OFFER, offer, options)
        })();
        let (state, delay) = match result {
            Ok(Admission::Granted) => {
                PROGRESS.set(context, Progress::new(poll.attempt, State::Translating))?;
                return Ok(StepDecision::go_to(
                    &TranslateDocument::default(),
                    poll.attempt,
                ));
            }
            Ok(Admission::Waiting) => {
                poll.queued = true;
                (State::Waiting, 2)
            }
            Ok(Admission::Paused) => {
                poll.queued = true;
                (State::AccountPaused, 3)
            }
            Ok(Admission::Full) => (State::AccountFull, 5),
            Ok(Admission::Draining) => (State::AccountDraining, 4),
            Err(SdkError::RpcLockConflict { .. }) => {
                poll.delay_seconds = 1;
                return Ok(StepDecision::go_to(&AcquirePermit::default(), poll));
            }
            Err(error) => {
                tracing::warn!(flow_id = context.flow_id(), %error, "account offer will retry");
                poll.delay_seconds = 5;
                return Ok(StepDecision::go_to(&AcquirePermit::default(), poll));
            }
        };
        if PROGRESS.get_required(context)?.state != state {
            PROGRESS.set(context, Progress::new(poll.attempt, state))?;
        }
        poll.delay_seconds = delay;
        Ok(StepDecision::go_to(&AcquirePermit::default(), poll))
    }
}

// dex:group group-id:vendor group-label:"Vendor translation"
// dex:explanation text:"Calls the vendor with the stable translation number as its reference."
#[derive(Default)]
struct TranslateDocument {
    vendor: Option<Vendor>,
}

impl Step for TranslateDocument {
    type Input = u64;

    fn options(&self) -> StepOptions<u64> {
        StepOptions::new()
            .execute_method_timeout(STEP_TIMEOUT)
            .heartbeat_timeout(Duration::from_secs(60))
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(3)
                    .total_duration(STEP_TIMEOUT * 3),
            )
            .on_execute_failure_proceed_to(&AwaitVendorSettlement)
    }

    fn execute(&self, context: &mut Context, attempt: u64) -> HandlerResult<StepDecision> {
        let work = WORK.get_required(context)?;
        // All retries of this Execute share its initial snapshot.
        let settlement = if STOP_REQUESTED.get_required(context)? {
            Settlement {
                attempt,
                vendor_result: None,
                error: None,
            }
        } else {
            self.vendor
                .as_ref()
                .expect("worker vendor")
                .translate(context, &work, attempt)?
        };
        Ok(StepDecision::go_to(&ReleasePermit::default(), settlement))
    }
}

// dex:group group-id:vendor group-label:"Vendor translation"
// dex:explanation text:"Keeps the slot reserved through the vendor's maximum duration after an uncertain result."
#[derive(Default)]
struct AwaitVendorSettlement;

impl Step for AwaitVendorSettlement {
    type Input = u64;

    fn options(&self) -> StepOptions<u64> {
        StepOptions::new()
            .wait_for_failure(WaitForFailurePolicy::Proceed)
            .on_execute_failure_proceed_to(&AwaitVendorSettlement)
    }

    fn wait_for(&self, _: &mut Context, _: u64) -> HandlerResult<Wait> {
        Ok(Wait::until(Timer::by_duration(HTTP_TIMEOUT)))
    }

    fn execute(&self, context: &mut Context, attempt: u64) -> HandlerResult<StepDecision> {
        if context.wait_for_method_failed() {
            return Ok(StepDecision::go_to(&AwaitVendorSettlement, attempt));
        }
        Ok(StepDecision::go_to(
            &ReleasePermit::default(),
            Settlement {
                attempt,
                vendor_result: None,
                error: Some("vendor result remained unknown".into()),
            },
        ))
    }
}

// dex:group group-id:outcome group-label:"Translation outcome"
// dex:explanation text:"Returns the waiting entry or running slot once this attempt has settled."
#[derive(Default)]
struct ReleasePermit {
    client: Option<Arc<Client>>,
}

impl Step for ReleasePermit {
    type Input = Settlement;

    fn options(&self) -> StepOptions<Settlement> {
        StepOptions::new()
            .execute_retry(RetryPolicy::new().maximum_interval(Duration::from_secs(3)))
            .on_execute_failure_proceed_to(&ReleasePermit::default())
    }

    fn execute(
        &self,
        context: &mut Context,
        settlement: Settlement,
    ) -> HandlerResult<StepDecision> {
        let work = WORK.get_required(context)?;
        let client = self.client.as_deref().expect("worker Client");
        let options = RpcInvokeOptions::new().request_id(format!(
            "release-{}-{}",
            context.flow_id(),
            settlement.attempt
        ));
        client
            .invoke_rpc_with_options(
                &work.receipt.account,
                account::RELEASE,
                ticket(context, settlement.attempt),
                options,
            )
            .map_err(HandlerError::from_error)?;
        PROGRESS.set(context, Progress::new(settlement.attempt, State::Settling))?;
        Ok(StepDecision::go_to(&RecordTranslationOutcome, settlement))
    }
}

// dex:group group-id:outcome group-label:"Translation outcome"
// dex:explanation text:"Records the final outcome and leaves the translation available for operator actions."
#[derive(Default)]
struct RecordTranslationOutcome;

impl Step for RecordTranslationOutcome {
    type Input = Settlement;

    fn options(&self) -> StepOptions<Settlement> {
        StepOptions::new()
            .execute_lock(STOP_REQUESTED.lock())
            .on_execute_failure_proceed_to(&RecordTranslationOutcome)
    }

    fn execute(
        &self,
        context: &mut Context,
        settlement: Settlement,
    ) -> HandlerResult<StepDecision> {
        let state = if STOP_REQUESTED.get_required(context)? {
            State::Stopped
        } else if settlement.vendor_result.is_some() {
            State::Succeeded
        } else {
            State::Failed
        };
        PROGRESS.set(
            context,
            Progress {
                attempt: settlement.attempt,
                state,
                vendor_result: settlement.vendor_result,
                error: settlement.error,
            },
        )?;
        Ok(StepDecision::dead_end())
    }
}

fn ticket(context: &Context, attempt: u64) -> Ticket {
    Ticket {
        translation_number: context.flow_id().to_owned(),
        attempt,
    }
}

pub fn start(client: &Client, work: &Work) -> SdkResult<()> {
    let options = StartFlowOptions::new()
        .request_id(format!("translate-{}", work.receipt.submission_number))
        .ignore_already_started(true)
        .initial_attribute(&WORK, work.clone())
        .initial_attribute(&PROGRESS, Progress::new(1, State::PendingAccount))
        .initial_attribute(&STOP_REQUESTED, false);
    client.start_flow_with_options(
        &TranslationFlow::default(),
        &work.receipt.translation_number,
        work.clone(),
        options,
    )?;
    Ok(())
}
