//! Translation service on Dex.
//!
//! * `TranslationFlow`  - one document translated at the vendor; Flow ID = translation (= submission) number.
//! * `IntakeFlow`       - durable "offer this document to its account until accepted"; never gives up.
//! * `AccountFlow`      - one long-lived Flow per vendor account: bounded waiting list (Channel),
//!   `max_running` worker Steps (the concurrency limit), close/drain.
use dex_sdk::*;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::Duration;

pub const ACCOUNTS: u64 = 4;
pub const DEFAULT_MAX_RUNNING: u32 = 25;
pub const DEFAULT_MAX_WAITING: u32 = 500;

static CLIENT: OnceLock<Arc<Client>> = OnceLock::new();

/// Called once by the serving process, before the Worker starts.
pub fn set_client(client: Arc<Client>) {
    let _ = CLIENT.set(client);
}
fn client() -> HandlerResult<&'static Arc<Client>> {
    CLIENT.get().ok_or_else(|| HandlerError::new("no-client", "client not initialised"))
}
fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}
fn retry_delay() -> Duration {
    Duration::from_secs(env_u64("INTAKE_RETRY_SECS", 20))
}
fn poll_delay() -> Duration {
    Duration::from_secs(env_u64("TRANSLATION_POLL_SECS", 10))
}
const FOREVER: Duration = Duration::from_secs(10 * 365 * 24 * 3600);

// ---------------------------------------------------------------- naming

/// Same customer -> same account (stable FNV-1a, never `DefaultHasher`).
pub fn account_for_customer(customer_id: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in customer_id.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("account-{}", h % ACCOUNTS + 1)
}
pub fn intake_flow_id(number: &str) -> String {
    format!("intake-{number}")
}

// ---------------------------------------------------------------- data

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Ticket {
    pub number: String,
    pub account: String,
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
    #[serde(default)]
    pub returns: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, Default)]
pub struct AccountStats {
    pub waiting: u32,
    pub running: u32,
    pub closing: bool,
    pub live_workers: u32,
    pub max_running: u32,
    pub max_waiting: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub enum AdmitReply {
    Accepted,
    Refused(String),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AccountStart {
    pub account: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Offer {
    pub ticket: Ticket,
    pub attempt: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Polling {
    pub ticket: Ticket,
    pub polls: u32,
}

pub static VENDOR_JOB: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("vendor-job-id"));
pub static STATS: LazyLock<Attribute<AccountStats>> = LazyLock::new(|| Attribute::new("account-stats"));
static REQUESTS: LazyLock<Channel<Ticket>> = LazyLock::new(|| Channel::new("waiting-documents"));
static STOP: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("close-signal"));

pub const ADMIT_DOCUMENT: Rpc<Ticket, AdmitReply> = Rpc::new("AdmitDocument");
pub const CLOSE_INTAKE: Rpc<(), ()> = Rpc::new("CloseIntake");

// ================================================================ TranslationFlow

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TranslationRequest {
    pub number: String,
    pub account: String,
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
}

#[derive(Default)]
pub struct TranslationFlow {
    translate: TranslateDocument,
}

impl Flow for TranslationFlow {
    type StartInput = TranslationRequest;
    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.translate)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&VENDOR_JOB)
    }
}

#[derive(Default)]
struct TranslateDocument;

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Sends the document to the vendor account and waits for the translation."
impl Step for TranslateDocument {
    type Input = TranslationRequest;

    fn options(&self) -> StepOptions<Self::Input> {
        // One vendor call may take up to 6 hours and cannot heartbeat while blocked.
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(7 * 3600))
            .heartbeat_timeout(Duration::from_secs(7 * 3600))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(5))
                    .maximum_interval(Duration::from_secs(300))
                    .total_duration(Duration::from_secs(72 * 3600)),
            )
    }

    fn execute(&self, context: &mut Context, req: Self::Input) -> HandlerResult<StepDecision> {
        let base = std::env::var("DEX_TEST_SERVICES_URL")
            .map_err(|_| HandlerError::new("config", "DEX_TEST_SERVICES_URL is not set"))?;
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(6 * 3600 + 1800))
            .build();
        // The translation number is the vendor reference: repeats are one translation.
        let body = serde_json::json!({
            "idempotency_key": req.number,
            "account": req.account,
            "submission_number": req.number,
            "customer_id": req.customer_id,
            "document_name": req.document_name,
            "target_language": req.target_language,
        });
        match agent.post(&format!("{base}/vendor/translations")).send_json(body) {
            Ok(resp) => {
                let v: serde_json::Value = resp.into_json().map_err(HandlerError::from_error)?;
                let job = v["vendor_job_id"].as_str().unwrap_or_default().to_string();
                VENDOR_JOB.set(context, job.clone())?;
                Ok(StepDecision::graceful_complete(job))
            }
            Err(ureq::Error::Status(code, _)) if (400..500).contains(&code) && code != 408 && code != 429 => {
                Ok(StepDecision::force_fail(format!("vendor rejected the document: HTTP {code}")))
            }
            Err(e) => Err(HandlerError::from_error(e)),
        }
    }
}

// ================================================================ IntakeFlow

#[derive(Default)]
pub struct IntakeFlow {
    offer: OfferDocument,
}

impl Flow for IntakeFlow {
    type StartInput = Offer;
    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.offer)
    }
}

#[derive(Default)]
struct OfferDocument;

fn start_account(account: &str, tag: &str) -> HandlerResult<()> {
    let max_running = env_u64("ACCOUNT_MAX_RUNNING", DEFAULT_MAX_RUNNING as u64) as u32;
    let max_waiting = env_u64("ACCOUNT_MAX_WAITING", DEFAULT_MAX_WAITING as u64) as u32;
    let stats = AccountStats { live_workers: max_running, max_running, max_waiting, ..Default::default() };
    let r = client()?.start_flow_with_options(
        &AccountFlow::default(),
        account,
        AccountStart { account: account.to_string() },
        StartFlowOptions::new()
            .id_reuse_policy(IdReusePolicy::AllowIfNotRunning)
            .request_id(format!("open-{account}-{tag}"))
            .ignore_already_started(true)
            .initial_attribute(&STATS, stats),
    );
    match r {
        Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => Ok(()),
        Err(e) => Err(HandlerError::from_error(e)),
    }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Offers the document to its vendor account until the account accepts it."
impl Step for OfferDocument {
    type Input = Offer;

    fn options(&self) -> StepOptions<Self::Input> {
        // A submitted document is never given up: retry (almost) forever.
        StepOptions::new().execute_retry(
            RetryPolicy::new().maximum_interval(Duration::from_secs(60)).total_duration(FOREVER),
        )
    }

    fn wait_for(&self, _c: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        if input.attempt == 0 {
            Ok(Wait::skip_immediately())
        } else {
            Ok(Wait::until(Timer::by_duration(retry_delay())))
        }
    }

    fn execute(&self, _c: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let t = &input.ticket;
        let mut opened = false;
        loop {
            match client()?.invoke_rpc(&t.account, ADMIT_DOCUMENT, t.clone()) {
                Ok(AdmitReply::Accepted) => return Ok(StepDecision::graceful_complete("accepted".to_string())),
                Ok(AdmitReply::Refused(_)) | Err(SdkError::FlowClosing { .. }) | Err(SdkError::RpcLockConflict { .. }) => {
                    return Ok(StepDecision::go_to(
                        &OfferDocument,
                        Offer { ticket: t.clone(), attempt: input.attempt + 1 },
                    ));
                }
                // Account is shut down (or never opened): a document sent to it opens it again.
                Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowNotFound { .. }) if !opened => {
                    opened = true;
                    start_account(&t.account, &format!("{}-{}-{}", t.number, t.returns, input.attempt))?;
                }
                Err(e) => return Err(HandlerError::from_error(e)),
            }
        }
    }
}

// ================================================================ AccountFlow

#[derive(Default)]
pub struct AccountFlow {
    open: OpenAccount,
    accept: AcceptNext,
    start: StartTranslation,
    await_t: AwaitTranslation,
    finish: FinishTranslation,
    ret: ReturnTicket,
}

impl Flow for AccountFlow {
    type StartInput = AccountStart;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open)
            .and(&self.accept)
            .and(&self.start)
            .and(&self.await_t)
            .and(&self.finish)
            .and(&self.ret)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&STATS).channel(&REQUESTS).channel(&STOP)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(ADMIT_DOCUMENT.lock(STATS.lock()), Self::admit)
            .procedure_without_input(CLOSE_INTAKE.lock(STATS.lock()), Self::close)
    }
}

impl AccountFlow {
    fn admit(&self, context: &mut Context, ticket: Ticket) -> HandlerResult<RpcResult<AdmitReply>> {
        let mut s = STATS.get_required(context)?;
        if s.closing {
            return Ok(RpcResult::new(AdmitReply::Refused("closing".into())));
        }
        if s.waiting >= s.max_waiting {
            return Ok(RpcResult::new(AdmitReply::Refused("waiting list full".into())));
        }
        s.waiting += 1;
        STATS.set(context, s)?;
        REQUESTS.publish(context, ticket)?;
        Ok(RpcResult::new(AdmitReply::Accepted))
    }

    fn close(&self, context: &mut Context) -> HandlerResult<()> {
        let mut s = STATS.get_required(context)?;
        if s.closing {
            return Ok(());
        }
        s.closing = true;
        // Wake every idle worker so that it can drain and exit.
        for i in 0..s.live_workers {
            STOP.publish(context, format!("close-{i}"))?;
        }
        STATS.set(context, s)
    }
}

fn exit_worker(context: &mut Context, mut s: AccountStats) -> HandlerResult<StepDecision> {
    s.live_workers = s.live_workers.saturating_sub(1);
    let last = s.live_workers == 0;
    STATS.set(context, s)?;
    if last {
        Ok(StepDecision::force_complete("closed".to_string()))
    } else {
        Ok(StepDecision::dead_end())
    }
}

#[derive(Default)]
struct OpenAccount;

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Starts the worker Steps that give the account its concurrency limit."
impl Step for OpenAccount {
    type Input = AccountStart;
    fn execute(&self, context: &mut Context, _i: Self::Input) -> HandlerResult<StepDecision> {
        let s = STATS.get_required(context)?;
        Ok(StepDecision::go_to_many((0..s.max_running).map(|_| StepMovement::to(&AcceptNext, ()))))
    }
}

#[derive(Default)]
struct AcceptNext;

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"A worker takes the next waiting document, or returns it when the account is closing."
impl Step for AcceptNext {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(STATS.lock())
    }

    fn wait_for(&self, context: &mut Context, _i: ()) -> HandlerResult<Wait> {
        let closing = STATS.get(context)?.map(|s| s.closing).unwrap_or(false);
        if closing {
            Ok(Wait::until(REQUESTS.at_most(1)))
        } else {
            Ok(Wait::any_of([REQUESTS.for_one(), STOP.for_one()]))
        }
    }

    fn execute(&self, context: &mut Context, _i: ()) -> HandlerResult<StepDecision> {
        let mut s = STATS.get_required(context)?;
        let tickets = REQUESTS.condition_results(context)?;
        let Some(ticket) = tickets.into_iter().next() else {
            if s.closing {
                return exit_worker(context, s);
            }
            return Ok(StepDecision::go_to(&AcceptNext, ()));
        };
        s.waiting = s.waiting.saturating_sub(1);
        if s.closing {
            // No new translation starts on a closing account: hand the document back.
            STATS.set(context, s)?;
            return Ok(StepDecision::go_to(&ReturnTicket, ticket));
        }
        s.running += 1;
        STATS.set(context, s)?;
        Ok(StepDecision::go_to(&StartTranslation, ticket))
    }
}

#[derive(Default)]
struct StartTranslation;

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Starts the document's translation job under its translation number."
impl Step for StartTranslation {
    type Input = Ticket;
    fn execute(&self, _c: &mut Context, t: Ticket) -> HandlerResult<StepDecision> {
        let r = client()?.start_flow_with_options(
            &TranslationFlow::default(),
            &t.number,
            TranslationRequest {
                number: t.number.clone(),
                account: t.account.clone(),
                customer_id: t.customer_id.clone(),
                document_name: t.document_name.clone(),
                target_language: t.target_language.clone(),
            },
            StartFlowOptions::new().request_id(format!("translate-{}", t.number)).ignore_already_started(true),
        );
        match r {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => {}
            Err(e) => return Err(HandlerError::from_error(e)),
        }
        Ok(StepDecision::go_to(&AwaitTranslation, Polling { ticket: t, polls: 0 }))
    }
}

#[derive(Default)]
struct AwaitTranslation;

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Polls the translation job until it has ended, so the slot is freed."
impl Step for AwaitTranslation {
    type Input = Polling;
    fn wait_for(&self, _c: &mut Context, p: Polling) -> HandlerResult<Wait> {
        if p.polls == 0 {
            Ok(Wait::skip_immediately())
        } else {
            Ok(Wait::until(Timer::by_duration(poll_delay())))
        }
    }
    fn execute(&self, _c: &mut Context, p: Polling) -> HandlerResult<StepDecision> {
        let info = client()?.describe_flow(&p.ticket.number).map_err(HandlerError::from_error)?;
        if info.status == FlowStatus::Running {
            Ok(StepDecision::go_to(&AwaitTranslation, Polling { ticket: p.ticket, polls: p.polls + 1 }))
        } else {
            Ok(StepDecision::go_to(&FinishTranslation, ()))
        }
    }
}

#[derive(Default)]
struct FinishTranslation;

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Frees the running slot and takes the next document, or exits when closing."
impl Step for FinishTranslation {
    type Input = ();
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(STATS.lock())
    }
    fn execute(&self, context: &mut Context, _i: ()) -> HandlerResult<StepDecision> {
        let mut s = STATS.get_required(context)?;
        s.running = s.running.saturating_sub(1);
        // When closing, AcceptNext drains (hands back) the waiting list before the worker exits.
        STATS.set(context, s)?;
        Ok(StepDecision::go_to(&AcceptNext, ()))
    }
}

#[derive(Default)]
struct ReturnTicket;

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Gives a waiting document of a closing account back to its intake to be offered again."
impl Step for ReturnTicket {
    type Input = Ticket;
    fn execute(&self, _c: &mut Context, mut t: Ticket) -> HandlerResult<StepDecision> {
        t.returns += 1;
        let r = client()?.start_flow_with_options(
            &IntakeFlow::default(),
            &intake_flow_id(&t.number),
            Offer { ticket: t.clone(), attempt: 1 }, // attempt>0: wait one retry delay before reopening
            StartFlowOptions::new()
                .id_reuse_policy(IdReusePolicy::AllowIfNotRunning)
                .request_id(format!("return-{}-{}", t.number, t.returns))
                .ignore_already_started(true),
        );
        match r {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => Ok(StepDecision::go_to(&AcceptNext, ())),
            Err(e) => Err(HandlerError::from_error(e)),
        }
    }
}

// ================================================================ wiring

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new()
        .register(TranslationFlow::default())?
        .register(IntakeFlow::default())?
        .register(AccountFlow::default())
}
