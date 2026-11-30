//! OrderFlow: one Flow per print order (Flow ID = order number).
//!
//! PrepareOrder forks one RenderPhoto Step per photo (all run at once, each with its own retries).
//! Every branch reports exactly one PhotoResult to a Join; AwaitPhotos waits for all of them,
//! builds the packing summary and completes the order with it.
use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, Join, JoinRound, PersistenceSchema,
    Rpc, RpcList, RpcResult, RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions,
    Wait,
};
use serde::{Deserialize, Serialize};
use std::sync::{LazyLock, OnceLock};
use std::time::Duration;

pub const MAX_PHOTOS: usize = 200;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Photo {
    pub photo_id: String,
    pub print_size: String,
    pub paper_type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OrderRequest {
    pub order_number: String,
    pub photos: Vec<Photo>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PhotoResult {
    pub photo_id: String,
    /// "rendered" or "failed"
    pub outcome: String,
    pub rendered_file: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PackingSummary {
    pub order_number: String,
    pub photo_count: usize,
    pub results: Vec<PhotoResult>,
}

/// "rendering" | "ready" | "failed"
pub static ORDER_STATUS: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("order-status"));
pub static PACKING_SUMMARY: LazyLock<Attribute<PackingSummary>> =
    LazyLock::new(|| Attribute::new("packing-summary"));
static PHOTO_RESULTS: LazyLock<Join<PhotoResult>> =
    LazyLock::new(|| Join::new("photo-results"));

pub const GET_ORDER_STATE: Rpc<(), OrderState> = Rpc::new("GetOrderState");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OrderState {
    pub status: String,
    pub packing_summary: Option<PackingSummary>,
}

static RENDER_URL: OnceLock<String> = OnceLock::new();

#[derive(Default)]
pub struct OrderFlow {
    prepare: PrepareOrder,
    render: RenderPhoto,
    record_failure: RecordRenderFailure,
    await_photos: AwaitPhotos,
}

impl OrderFlow {
    /// `render_service_url` is read from DEX_TEST_SERVICES_URL by the caller.
    pub fn new(render_service_url: &str) -> Self {
        let _ = RENDER_URL.set(render_service_url.trim_end_matches('/').to_string());
        Self::default()
    }

    fn get_order_state(&self, context: &mut Context) -> HandlerResult<RpcResult<OrderState>> {
        let status = ORDER_STATUS.get(context)?.unwrap_or_else(|| "rendering".to_string());
        let packing_summary = PACKING_SUMMARY.get(context)?;
        Ok(RpcResult::new(OrderState { status, packing_summary }))
    }
}

impl Flow for OrderFlow {
    type StartInput = OrderRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.prepare)
            .and(&self.render)
            .and(&self.record_failure)
            .and(&self.await_photos)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ORDER_STATUS)
            .attribute(&PACKING_SUMMARY)
            .join(&PHOTO_RESULTS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function_without_input(GET_ORDER_STATE, Self::get_order_state)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderTask {
    pub order_number: String,
    pub photo: Photo,
    pub round: JoinRound,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AwaitInput {
    pub order_number: String,
    /// Photo IDs in the order's original order.
    pub photo_ids: Vec<String>,
    pub round: JoinRound,
}

/// Valid order: 1..=200 photos with unique photo IDs.
pub fn validate(order: &OrderRequest) -> Result<(), String> {
    let n = order.photos.len();
    if order.order_number.trim().is_empty() {
        return Err("order_number is required".into());
    }
    if n == 0 || n > MAX_PHOTOS {
        return Err("an order has between 1 and 200 photos".into());
    }
    let ids: std::collections::HashSet<_> = order.photos.iter().map(|p| &p.photo_id).collect();
    if ids.len() != n {
        return Err("photo IDs must be unique within an order".into());
    }
    Ok(())
}

#[derive(Default)]
struct PrepareOrder;
impl Step for PrepareOrder {
    type Input = OrderRequest;
    fn execute(&self, context: &mut Context, order: OrderRequest) -> HandlerResult<StepDecision> {
        if let Err(reason) = validate(&order) {
            ORDER_STATUS.set(context, "failed".to_string())?;
            return Ok(StepDecision::force_fail(reason));
        }
        ORDER_STATUS.set(context, "rendering".to_string())?;
        let photo_ids: Vec<String> = order.photos.iter().map(|p| p.photo_id.clone()).collect();
        let order_number = order.order_number.clone();
        let branches = order
            .photos
            .into_iter()
            .map(|photo| {
                let order_number = order_number.clone();
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RenderPhoto,
                        RenderTask { order_number, photo, round: round.clone() },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = PHOTO_RESULTS.fork(context, branches, |round| {
            StepMovement::to(
                &AwaitPhotos,
                AwaitInput { order_number, photo_ids, round: round.clone() },
            )
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

const RENDER_CALL_TIMEOUT: Duration = Duration::from_secs(330); // service answers within 5 minutes

/// One photo = one Step execution: own retries (up to an hour), own failure route.
#[derive(Default)]
struct RenderPhoto;
impl Step for RenderPhoto {
    type Input = RenderTask;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(6 * 60))
            .heartbeat_timeout(Duration::from_secs(7 * 60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(5))
                    .backoff_coefficient(2.0)
                    .maximum_interval(Duration::from_secs(60))
                    .total_duration(Duration::from_secs(3600)),
            )
            .on_execute_failure_proceed_to(&RecordRenderFailure)
    }

    fn execute(&self, context: &mut Context, task: RenderTask) -> HandlerResult<StepDecision> {
        let base = RENDER_URL.get().ok_or_else(|| HandlerError::new("Config", "render URL not set"))?;
        let body = serde_json::json!({
            "order_number": task.order_number,
            "photo_id": task.photo.photo_id,
            "print_size": task.photo.print_size,
            "paper_type": task.photo.paper_type,
        });
        let response = ureq::AgentBuilder::new()
            .timeout(RENDER_CALL_TIMEOUT)
            .build()
            .post(&format!("{base}/render/photos"))
            .send_json(body);
        match response {
            Ok(resp) => {
                let value: serde_json::Value = resp
                    .into_json()
                    .map_err(|e| HandlerError::new("Render", format!("bad response: {e}")))?;
                let file = value
                    .get("rendered_file")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| HandlerError::new("Render", "response lacks rendered_file"))?
                    .to_string();
                PHOTO_RESULTS.end_branch(
                    context,
                    &task.round,
                    PhotoResult {
                        photo_id: task.photo.photo_id,
                        outcome: "rendered".into(),
                        rendered_file: Some(file),
                        error: None,
                    },
                )
            }
            // 4xx other than 429/408 is a permanent rejection: report it now instead of retrying.
            Err(ureq::Error::Status(code, _)) if (400..500).contains(&code) && code != 408 && code != 429 => {
                PHOTO_RESULTS.end_branch(
                    context,
                    &task.round,
                    PhotoResult {
                        photo_id: task.photo.photo_id,
                        outcome: "failed".into(),
                        rendered_file: None,
                        error: Some(format!("render rejected with HTTP {code}")),
                    },
                )
            }
            Err(e) => Err(HandlerError::new("Render", format!("render call failed: {e}"))),
        }
    }
}

/// Runs when a photo's retries are exhausted; still reports exactly once for that branch.
#[derive(Default)]
struct RecordRenderFailure;
impl Step for RecordRenderFailure {
    type Input = RenderTask;
    fn execute(&self, context: &mut Context, task: RenderTask) -> HandlerResult<StepDecision> {
        PHOTO_RESULTS.end_branch(
            context,
            &task.round,
            PhotoResult {
                photo_id: task.photo.photo_id,
                outcome: "failed".into(),
                rendered_file: None,
                error: Some("render still failing after retrying for an hour".into()),
            },
        )
    }
}

/// Waits for every photo, then finishes the order with its packing summary.
#[derive(Default)]
struct AwaitPhotos;
impl Step for AwaitPhotos {
    type Input = AwaitInput;

    fn wait_for(&self, _context: &mut Context, input: AwaitInput) -> HandlerResult<Wait> {
        Ok(Wait::until(PHOTO_RESULTS.for_all_branches(&input.round)))
    }

    fn execute(&self, context: &mut Context, input: AwaitInput) -> HandlerResult<StepDecision> {
        let received = PHOTO_RESULTS.branch_results(context, &input.round)?;
        // One result per photo, in the order's original photo order.
        let results: Vec<PhotoResult> = input
            .photo_ids
            .iter()
            .filter_map(|id| received.iter().find(|r| &r.photo_id == id).cloned())
            .collect();
        let failed: Vec<&str> =
            results.iter().filter(|r| r.outcome != "rendered").map(|r| r.photo_id.as_str()).collect();
        if !failed.is_empty() || results.len() != input.photo_ids.len() {
            // An order is ready only when every photo is rendered.
            ORDER_STATUS.set(context, "failed".to_string())?;
            return Ok(StepDecision::force_fail(format!("photos not rendered: {}", failed.join(", "))));
        }
        let summary = PackingSummary {
            order_number: input.order_number,
            photo_count: results.len(),
            results,
        };
        ORDER_STATUS.set(context, "ready".to_string())?;
        PACKING_SUMMARY.set(context, summary.clone())?;
        Ok(StepDecision::graceful_complete(summary))
    }
}
