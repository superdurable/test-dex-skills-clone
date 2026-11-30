use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, Join, JoinRound, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};

use crate::model::*;
use crate::render_service::render_photo;

pub static ORDER_STATUS: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("order-status"));
pub static PACKING_SUMMARY: LazyLock<Attribute<PackingSummary>> =
    LazyLock::new(|| Attribute::new("packing-summary"));
/// One result per photo per round. The Join counts the branches, so nothing else tracks them.
pub static PHOTO_RENDERED: LazyLock<Join<PhotoRender>> =
    LazyLock::new(|| Join::new("photo-rendered"));

/// One order is one durable Flow. The Flow ID is the order ID.
#[derive(Default)]
pub struct PrintOrderFlow {
    receive_order: ReceiveOrder,
    render_photo: RenderPhoto,
    record_render_failure: RecordRenderFailure,
    pack_order: PackOrder,
}

impl Flow for PrintOrderFlow {
    type StartInput = PrintOrder;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.receive_order)
            .and(&self.render_photo)
            .and(&self.record_render_failure)
            .and(&self.pack_order)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ORDER_STATUS)
            .attribute(&PACKING_SUMMARY)
            .join(&PHOTO_RENDERED)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderTask {
    pub order_id: String,
    pub index: usize,
    pub photo: Photo,
    pub round: JoinRound,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PackTask {
    pub order_id: String,
    pub round: JoinRound,
}

/// Validates the order and starts every photo's render at once, plus the one join Step.
#[derive(Default)]
pub struct ReceiveOrder;

impl Step for ReceiveOrder {
    type Input = PrintOrder;

    fn execute(&self, context: &mut Context, order: Self::Input) -> HandlerResult<StepDecision> {
        let mut ids: Vec<&str> = order.photos.iter().map(|p| p.photo_id.as_str()).collect();
        ids.sort_unstable();
        ids.dedup();
        let problem = if order.photos.is_empty() || order.photos.len() > MAX_PHOTOS {
            Some(format!("an order needs 1 to {MAX_PHOTOS} photos, got {}", order.photos.len()))
        } else if ids.len() != order.photos.len() {
            Some("photo IDs must be unique within an order".to_string())
        } else {
            None
        };
        if let Some(reason) = problem {
            ORDER_STATUS.set(context, STATUS_REJECTED.to_string())?;
            return Ok(StepDecision::force_fail(reason));
        }
        ORDER_STATUS.set(context, STATUS_RENDERING.to_string())?;

        let order_id = order.order_id.clone();
        let branches: Vec<Box<dyn FnOnce(&JoinRound) -> StepMovement>> = order
            .photos
            .into_iter()
            .enumerate()
            .map(|(index, photo)| {
                let order_id = order_id.clone();
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RenderPhoto::default(),
                        RenderTask { order_id, index, photo, round: round.clone() },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = PHOTO_RENDERED.fork(context, branches, |round| {
            StepMovement::to(&PackOrder::default(), PackTask { order_id, round })
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

/// Renders one photo. Only this Step retries, so other photos are never rendered again.
pub struct RenderPhoto {
    retry_window: Duration,
}

impl Default for RenderPhoto {
    fn default() -> Self {
        // One hour. RENDER_RETRY_SECONDS shortens it for local failure drills.
        let seconds = std::env::var("RENDER_RETRY_SECONDS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(3600);
        Self { retry_window: Duration::from_secs(seconds) }
    }
}

impl Step for RenderPhoto {
    type Input = RenderTask;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(15 * 60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(5))
                    .backoff_coefficient(2.0)
                    .maximum_interval(Duration::from_secs(5 * 60))
                    .total_duration(self.retry_window),
            )
            .on_execute_failure_proceed_to(&RecordRenderFailure)
    }

    fn execute(&self, context: &mut Context, task: Self::Input) -> HandlerResult<StepDecision> {
        let key = format!("{}-{}", context.flow_id(), task.index);
        let output = render_photo(&task.photo, &key)
            .map_err(|message| HandlerError::new("RenderFailed", message))?;
        let render = PhotoRender {
            index: task.index,
            photo_id: task.photo.photo_id,
            result: RenderResult::Rendered { output },
        };
        PHOTO_RENDERED.end_branch(context, &task.round, render)
    }
}

/// Runs when a photo's retries are exhausted. It still reports one result, so the join fires and
/// the other photos are never held up.
#[derive(Default)]
pub struct RecordRenderFailure;

impl Step for RecordRenderFailure {
    type Input = RenderTask;

    fn execute(&self, context: &mut Context, task: Self::Input) -> HandlerResult<StepDecision> {
        let reason = context
            .recovery_error()
            .map(|e| format!("{}: {}", e.error_type(), e.detail()))
            .unwrap_or_else(|| "render failed".to_string());
        let render = PhotoRender {
            index: task.index,
            photo_id: task.photo.photo_id,
            result: RenderResult::Failed { reason },
        };
        PHOTO_RENDERED.end_branch(context, &task.round, render)
    }
}

/// The single join: waits for every photo, then packs the order.
#[derive(Default)]
pub struct PackOrder;

impl Step for PackOrder {
    type Input = PackTask;

    fn wait_for(&self, _context: &mut Context, task: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(PHOTO_RENDERED.for_all_branches(&task.round)))
    }

    fn execute(&self, context: &mut Context, task: Self::Input) -> HandlerResult<StepDecision> {
        let mut renders = PHOTO_RENDERED.branch_results(context, &task.round)?;
        renders.sort_by_key(|r| r.index);
        let failed: Vec<&str> = renders
            .iter()
            .filter(|r| matches!(r.result, RenderResult::Failed { .. }))
            .map(|r| r.photo_id.as_str())
            .collect();
        if !failed.is_empty() {
            // Not ready: an order is ready only when every photo is rendered.
            ORDER_STATUS.set(context, STATUS_RENDER_FAILED.to_string())?;
            return Ok(StepDecision::force_fail(format!(
                "photos failed to render: {}",
                failed.join(", ")
            )));
        }
        let summary = PackingSummary {
            order_id: task.order_id,
            photo_count: renders.len(),
            renders,
        };
        PACKING_SUMMARY.set(context, summary.clone())?;
        ORDER_STATUS.set(context, STATUS_READY.to_string())?;
        Ok(StepDecision::force_complete(summary))
    }
}
