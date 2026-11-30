//! Print order Flow: renders every photo in parallel (one Step per photo, joined),
//! then finishes with a packing summary.
use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::*;
use serde::{Deserialize, Serialize};

pub const STATUS_RENDERING: &str = "rendering";
pub const STATUS_READY: &str = "ready";
pub const STATUS_FAILED: &str = "failed";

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

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PhotoResult {
    pub index: usize,
    pub photo_id: String,
    /// "rendered" or "failed"
    pub outcome: String,
    pub rendered_file: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PackingSummary {
    pub order_number: String,
    pub photo_count: usize,
    pub results: Vec<PhotoResult>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderInput {
    pub order_number: String,
    pub index: usize,
    pub photo: Photo,
    pub round: JoinRound,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CollectInput {
    pub order_number: String,
    pub round: JoinRound,
}

pub static ORDER_STATUS: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("order-status"));
pub static PACKING_SUMMARY: LazyLock<Attribute<PackingSummary>> =
    LazyLock::new(|| Attribute::new("packing-summary"));
pub static PHOTO_RENDERED: LazyLock<Join<PhotoResult>> =
    LazyLock::new(|| Join::new("photo-rendered"));

const RENDER_CALL_TIMEOUT: Duration = Duration::from_secs(5 * 60 + 30);

#[derive(Default)]
pub struct PrintOrderFlow {
    start_rendering: StartRendering,
    render_photo: RenderPhoto,
    record_render_failure: RecordRenderFailure,
    complete_order: CompleteOrder,
}

impl Flow for PrintOrderFlow {
    type StartInput = OrderRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start_rendering)
            .and(&self.render_photo)
            .and(&self.record_render_failure)
            .and(&self.complete_order)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ORDER_STATUS)
            .attribute(&PACKING_SUMMARY)
            .join(&PHOTO_RENDERED)
    }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Starts one render Step per photo, all at the same time, plus the Step that joins them."
#[derive(Default)]
struct StartRendering;

impl Step for StartRendering {
    type Input = OrderRequest;

    fn execute(&self, context: &mut Context, order: Self::Input) -> HandlerResult<StepDecision> {
        ORDER_STATUS.set(context, STATUS_RENDERING.to_string())?;
        let order_number = order.order_number.clone();
        let builders: Vec<Box<dyn FnOnce(&JoinRound) -> StepMovement>> = order
            .photos
            .into_iter()
            .enumerate()
            .map(|(index, photo)| {
                let order_number = order_number.clone();
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RenderPhoto,
                        RenderInput { order_number, index, photo, round: round.clone() },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = PHOTO_RENDERED.fork(context, builders, |round| {
            StepMovement::to(&CompleteOrder, CollectInput { order_number, round })
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Renders one photo through the render service and reports its result; retried for up to an hour."
#[derive(Default)]
struct RenderPhoto;

impl Step for RenderPhoto {
    type Input = RenderInput;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(6 * 60))
            .heartbeat_timeout(Duration::from_secs(7 * 60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(2))
                    .backoff_coefficient(2.0)
                    .maximum_interval(Duration::from_secs(60))
                    .total_duration(Duration::from_secs(60 * 60)),
            )
            .on_execute_failure_proceed_to(&RecordRenderFailure)
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let base = std::env::var("DEX_TEST_SERVICES_URL")
            .map_err(|e| HandlerError::new("MissingConfig", e.to_string()))?;
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(RENDER_CALL_TIMEOUT))
            .http_status_as_error(false)
            .build()
            .into();
        let body = serde_json::json!({
            "order_number": input.order_number,
            "photo_id": input.photo.photo_id,
            "print_size": input.photo.print_size,
            "paper_type": input.photo.paper_type,
        });
        let mut response = agent
            .post(&format!("{}/render/photos", base.trim_end_matches('/')))
            .send_json(&body)
            .map_err(|e| HandlerError::new("RenderTransportError", e.to_string()))?;
        let status = response.status().as_u16();
        let value: serde_json::Value = response
            .body_mut()
            .read_json()
            .map_err(|e| HandlerError::new("RenderBadResponse", e.to_string()))?;
        let result = if status == 200 {
            let file = value["rendered_file"].as_str().ok_or_else(|| {
                HandlerError::new("RenderBadResponse", "missing rendered_file")
            })?;
            PhotoResult {
                index: input.index,
                photo_id: input.photo.photo_id.clone(),
                outcome: "rendered".into(),
                rendered_file: Some(file.to_string()),
                error: None,
            }
        } else if status >= 500 || status == 429 || status == 408 {
            // Temporary (e.g. 503 unavailable): retry this photo only.
            return Err(HandlerError::new(
                "RenderUnavailable",
                format!("render service answered {status}: {value}"),
            ));
        } else {
            // Permanent rejection: no point retrying.
            PhotoResult {
                index: input.index,
                photo_id: input.photo.photo_id.clone(),
                outcome: "failed".into(),
                rendered_file: None,
                error: Some(format!("render rejected ({status}): {value}")),
            }
        };
        PHOTO_RENDERED.end_branch(context, &input.round, result)
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Reports a failed render result for a photo whose retries ran out, so the join still completes."
#[derive(Default)]
struct RecordRenderFailure;

impl Step for RecordRenderFailure {
    type Input = RenderInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let detail = context
            .recovery_error()
            .map(|e| format!("{}: {}", e.error_type(), e.detail()))
            .unwrap_or_else(|| "render failed".into());
        let result = PhotoResult {
            index: input.index,
            photo_id: input.photo.photo_id.clone(),
            outcome: "failed".into(),
            rendered_file: None,
            error: Some(detail),
        };
        PHOTO_RENDERED.end_branch(context, &input.round, result)
    }
}

// dex:group group-id:packing group-label:"Packing"
// dex:explanation text:"Waits for every photo's result, then publishes the packing summary and finishes the order."
#[derive(Default)]
struct CompleteOrder;

impl Step for CompleteOrder {
    type Input = CollectInput;

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(PHOTO_RENDERED.for_all_branches(&input.round)))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let mut results = PHOTO_RENDERED.branch_results(context, &input.round)?;
        results.sort_by_key(|r| r.index);
        let summary = PackingSummary {
            order_number: input.order_number,
            photo_count: results.len(),
            results,
        };
        if summary.results.iter().any(|r| r.outcome != "rendered") {
            PACKING_SUMMARY.set(context, summary)?;
            ORDER_STATUS.set(context, STATUS_FAILED.to_string())?;
            return Ok(StepDecision::force_fail("one or more photos could not be rendered"));
        }
        PACKING_SUMMARY.set(context, summary.clone())?;
        ORDER_STATUS.set(context, STATUS_READY.to_string())?;
        Ok(StepDecision::graceful_complete(summary))
    }
}
