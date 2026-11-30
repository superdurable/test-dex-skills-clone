use crate::account::{AccountStart, VendorAccountFlow, CLOSING, RUNNING, SLOTS_ALIVE, SUBMIT_DOCUMENT};
use crate::model::*;
use dex_sdk::*;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

pub static STATE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("translation-state"));
pub static EPOCH: LazyLock<Attribute<i64>> = LazyLock::new(|| Attribute::new("offer-epoch"));
pub static DOCUMENT: LazyLock<Attribute<Document>> = LazyLock::new(|| Attribute::new("document"));
pub static VENDOR_JOB: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("vendor-job-id"));

/// Called by the account when it gives this document a running slot. Input: offer epoch.
pub const GRANT_SLOT: Rpc<i64, bool> = Rpc::new("GrantTranslationSlot");
/// Called by an account that closed its intake while this document waited. Input: offer epoch.
pub const RETURN_DOCUMENT: Rpc<i64, bool> = Rpc::new("ReturnDocumentToOffer");

pub const STATE_AWAITING: &str = "awaiting-account";
pub const STATE_TRANSLATING: &str = "translating";
pub const STATE_TRANSLATED: &str = "translated";
pub const STATE_REJECTED: &str = "rejected-by-vendor";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OfferInput {
    pub document: Document,
    pub attempt: u32,
    pub delay_secs: u64,
}

pub struct TranslationFlow {
    offer: OfferToAccount,
    translate: TranslateDocument,
}

impl TranslationFlow {
    pub fn new(client: Option<Arc<Client>>, vendor_url: String) -> Self {
        Self { offer: OfferToAccount { client }, translate: TranslateDocument { vendor_url } }
    }

    fn grant_slot(&self, context: &mut Context, epoch: i64) -> HandlerResult<RpcResult<bool>> {
        let state = STATE.get(context)?;
        let current = EPOCH.get(context)?.unwrap_or(0);
        if state.as_deref() != Some(STATE_AWAITING) || current != epoch {
            return Ok(RpcResult::new(false));
        }
        STATE.set(context, STATE_TRANSLATING.to_string())?;
        let document = DOCUMENT.get_required(context)?;
        Ok(RpcResult::new(true).then(StepMovement::to(&self.translate, document)))
    }

    fn return_document(&self, context: &mut Context, epoch: i64) -> HandlerResult<RpcResult<bool>> {
        let state = STATE.get(context)?;
        let current = EPOCH.get(context)?.unwrap_or(0);
        if state.as_deref() != Some(STATE_AWAITING) || current != epoch {
            return Ok(RpcResult::new(false));
        }
        EPOCH.set(context, current + 1)?;
        let document = DOCUMENT.get_required(context)?;
        let input = OfferInput { document, attempt: 0, delay_secs: RETURNED_RETRY_DELAY_SECS };
        Ok(RpcResult::new(true).then(StepMovement::to(&self.offer, input)))
    }
}

impl Flow for TranslationFlow {
    type StartInput = OfferInput;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.offer).and(&self.translate)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATE)
            .attribute(&EPOCH)
            .attribute(&DOCUMENT)
            .attribute(&VENDOR_JOB)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(GRANT_SLOT.lock(STATE.lock()), Self::grant_slot)
            .function(RETURN_DOCUMENT.lock(STATE.lock()), Self::return_document)
    }
}

/// Offers the document to its vendor account until the account accepts it. A refused or
/// unreachable offer is repeated after a pause, so a submitted document is never dropped.
pub struct OfferToAccount {
    client: Option<Arc<Client>>,
}

impl Step for OfferToAccount {
    type Input = OfferInput;

    fn wait_for(&self, _context: &mut Context, input: OfferInput) -> HandlerResult<Wait> {
        if input.delay_secs == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::until(Timer::by_duration(Duration::from_secs(input.delay_secs))))
    }

    fn execute(&self, context: &mut Context, input: OfferInput) -> HandlerResult<StepDecision> {
        let client = self.client.as_ref().ok_or_else(|| HandlerError::new("config", "no client"))?;
        let epoch = EPOCH.get(context)?.unwrap_or(0);
        let document = &input.document;
        let account_flow = account_flow_id(&document.account);

        // The account is closed (or never opened) when no run is active; a document sent opens it.
        let start = StartFlowOptions::new()
            .id_reuse_policy(IdReusePolicy::AllowIfNotRunning)
            .initial_attribute(&RUNNING, 0)
            .initial_attribute(&SLOTS_ALIVE, MAX_RUNNING)
            .initial_attribute(&CLOSING, false);
        match client.start_flow_with_options(
            &VendorAccountFlow::new(None),
            &account_flow,
            AccountStart { account: document.account.clone() },
            start,
        ) {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => {}
            Err(error) => return Err(HandlerError::from_error(error)),
        }

        let queued = QueuedDoc { number: document.number.clone(), epoch, run_id: context.run_id().to_string() };
        let request_id = format!("offer-{}-{}-{}-{}", document.number, context.run_id(), epoch, input.attempt);
        // The account's lock is shared with its slot Steps; a refused lock is retried briefly here
        // (older servers answer a busy lock at once instead of waiting for it).
        let mut reply;
        let mut tries = 0u64;
        loop {
            reply = client.invoke_rpc_with_options(
                &account_flow,
                SUBMIT_DOCUMENT,
                queued.clone(),
                RpcInvokeOptions::new().request_id(request_id.clone()),
            );
            tries += 1;
            if !matches!(reply, Err(SdkError::RpcLockConflict { .. })) || tries >= 40 || context.is_cancelled() {
                break;
            }
            let jitter = (u64::from(context.attempt()) * 7 + tries * 13 + document.number.len() as u64 * tries) % 150;
            std::thread::sleep(Duration::from_millis(100 + jitter + 20 * tries.min(10)));
        }
        if !matches!(reply, Ok(SubmitReply::Accepted)) {
            tracing::info!(number = %document.number, attempt = input.attempt, outcome = ?reply.as_ref().map_err(|e| e.to_string()), "document not accepted by account, offering again later");
        }
        match reply {
            // The account now owns the wait. It calls GrantTranslationSlot when a slot is free.
            Ok(SubmitReply::Accepted) => Ok(StepDecision::dead_end()),
            Ok(SubmitReply::Full) | Ok(SubmitReply::Closing) => Ok(retry_offer(input)),
            // The account closed or is closing right now: offer again later, which reopens it.
            Err(SdkError::FlowNotActiveOrNotFound { .. })
            | Err(SdkError::FlowNotFound { .. })
            | Err(SdkError::FlowClosing { .. })
            | Err(SdkError::RpcLockConflict { .. }) => Ok(retry_offer(input)),
            Err(error) => Err(HandlerError::from_error(error)),
        }
    }
}

fn retry_offer(input: OfferInput) -> StepDecision {
    let next = OfferInput { attempt: input.attempt + 1, delay_secs: REFUSED_RETRY_DELAY_SECS, ..input };
    StepDecision::go_to(&OfferToAccount { client: None }, next)
}

/// One call to the vendor service, keyed by the translation number so repeats are one translation.
pub struct TranslateDocument {
    vendor_url: String,
}

const VENDOR_CALL_TIMEOUT: Duration = Duration::from_secs(6 * 3600 + 1800);
const VENDOR_STEP_TIMEOUT: Duration = Duration::from_secs(7 * 3600);

impl Step for TranslateDocument {
    type Input = Document;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(VENDOR_STEP_TIMEOUT)
            .heartbeat_timeout(VENDOR_STEP_TIMEOUT)
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(10))
                    .maximum_attempts(5)
                    .total_duration(Duration::from_secs(48 * 3600)),
            )
    }

    fn execute(&self, context: &mut Context, document: Document) -> HandlerResult<StepDecision> {
        let agent = ureq::AgentBuilder::new().timeout(VENDOR_CALL_TIMEOUT).build();
        let body = serde_json::json!({
            "idempotency_key": document.number,
            "account": document.account,
            "submission_number": document.number,
            "customer_id": document.customer_id,
            "document_name": document.document_name,
            "target_language": document.target_language,
        });
        let url = format!("{}/vendor/translations", self.vendor_url.trim_end_matches('/'));
        match agent.post(&url).send_json(body) {
            Ok(response) => {
                let value: serde_json::Value = response.into_json().map_err(HandlerError::from_error)?;
                let vendor_job_id = value["vendor_job_id"]
                    .as_str()
                    .ok_or_else(|| HandlerError::new("vendor", "response has no vendor_job_id"))?
                    .to_string();
                VENDOR_JOB.set(context, vendor_job_id.clone())?;
                STATE.set(context, STATE_TRANSLATED.to_string())?;
                Ok(StepDecision::graceful_complete(TranslationResult { vendor_job_id }))
            }
            // The vendor confirmed it will never accept this request: do not spend retries on it.
            Err(ureq::Error::Status(code, response)) if (400..500).contains(&code) && code != 408 && code != 429 => {
                let detail = response.into_string().unwrap_or_default();
                STATE.set(context, STATE_REJECTED.to_string())?;
                Ok(StepDecision::force_fail(format!("vendor rejected translation ({code}): {detail}")))
            }
            Err(error) => Err(HandlerError::from_error(error)),
        }
    }
}
