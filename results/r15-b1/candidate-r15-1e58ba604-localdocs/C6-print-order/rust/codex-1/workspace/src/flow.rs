use std::{sync::LazyLock, time::Duration};

use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, Join, JoinRound, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepDurability, StepList, StepMovement, StepOptions, Wait,
};
use reqwest::{StatusCode, Url, blocking::Client};
use serde::{Deserialize, Serialize};

pub const MAX_PHOTOS: usize = 200;
const HTTP_TIMEOUT: Duration = Duration::from_secs(305);
const RENDER_STEP_TIMEOUT: Duration = Duration::from_secs(315);
const RENDER_RETRY_BUDGET: Duration = Duration::from_secs(3600);

static RENDERS: LazyLock<Join<PhotoOutcome>> = LazyLock::new(|| Join::new("photo-renders"));
pub static PACKING_SUMMARY: LazyLock<Attribute<PackingSummary>> =
    LazyLock::new(|| Attribute::new("packing-summary"));
pub static FAILED_PHOTOS: LazyLock<Attribute<Vec<FailedPhoto>>> =
    LazyLock::new(|| Attribute::new("failed-photos"));

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PrintOrder {
    pub order_number: String,
    pub photos: Vec<Photo>,
}

impl PrintOrder {
    pub fn validate(&self) -> Result<(), String> {
        if self.order_number.trim().is_empty() {
            return Err("order_number is required".into());
        }
        if !(1..=MAX_PHOTOS).contains(&self.photos.len()) {
            return Err(format!("an order must contain 1 to {MAX_PHOTOS} photos"));
        }
        for (index, photo) in self.photos.iter().enumerate() {
            if [&photo.photo_id, &photo.print_size, &photo.paper_type]
                .iter()
                .any(|field| field.trim().is_empty())
            {
                return Err(format!(
                    "photo line {} requires photo_id, print_size, and paper_type",
                    index + 1
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Photo {
    photo_id: String,
    print_size: String,
    paper_type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderResult {
    photo_id: String,
    rendered_file: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PackingSummary {
    photo_count: usize,
    photos: Vec<RenderResult>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FailedPhoto {
    line: usize,
    photo_id: String,
    error: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct PhotoOutcome {
    index: usize,
    result: Result<RenderResult, FailedPhoto>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct RenderInput {
    index: usize,
    round: JoinRound,
    request: RenderRequest,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct RenderRequest {
    order_number: String,
    #[serde(flatten)]
    photo: Photo,
}

#[derive(Clone)]
pub struct PhotoPrintOrder {
    dispatch: DispatchPhotos,
    render: RenderPhoto,
    record_failure: RecordRenderFailure,
    finish: FinishOrder,
}

impl PhotoPrintOrder {
    pub fn new(service_base: &str) -> Result<Self, Box<dyn std::error::Error>> {
        let mut endpoint = Url::parse(service_base)?;
        if !matches!(endpoint.scheme(), "http" | "https")
            || endpoint.host_str().is_none()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
        {
            return Err("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL".into());
        }
        endpoint
            .path_segments_mut()
            .map_err(|_| "render service URL cannot hold path segments")?
            .pop_if_empty()
            .extend(["render", "photos"]);
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let render = RenderPhoto { http, endpoint };
        Ok(Self {
            dispatch: DispatchPhotos {
                render: render.clone(),
            },
            render,
            record_failure: RecordRenderFailure,
            finish: FinishOrder,
        })
    }
}

impl Flow for PhotoPrintOrder {
    type StartInput = PrintOrder;

    fn steps(&self) -> StepList<'_, PrintOrder> {
        StepList::start(&self.dispatch)
            .and(&self.render)
            .and(&self.record_failure)
            .and(&self.finish)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .join(&RENDERS)
            .attribute(&PACKING_SUMMARY)
            .attribute(&FAILED_PHOTOS)
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Validates the order and dispatches one render for each photo line."
#[derive(Clone)]
struct DispatchPhotos {
    render: RenderPhoto,
}

impl Step for DispatchPhotos {
    type Input = PrintOrder;

    fn execute(&self, context: &mut Context, order: PrintOrder) -> HandlerResult<StepDecision> {
        if let Err(error) = order.validate() {
            return Ok(StepDecision::force_fail(error));
        }
        if context.flow_id() != order.order_number {
            return Ok(StepDecision::force_fail("Flow ID must equal order_number"));
        }
        let render = &self.render;
        let branches = order
            .photos
            .into_iter()
            .enumerate()
            .map(|(index, photo)| {
                let request = RenderRequest {
                    order_number: order.order_number.clone(),
                    photo,
                };
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        render,
                        RenderInput {
                            index,
                            round: round.clone(),
                            request,
                        },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = RENDERS.fork(context, branches, |round| {
            StepMovement::to(&FinishOrder, round)
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Renders one photo and retries failures independently of the other photos."
#[derive(Clone)]
struct RenderPhoto {
    http: Client,
    endpoint: Url,
}

impl Step for RenderPhoto {
    type Input = RenderInput;

    fn options(&self) -> StepOptions<RenderInput> {
        StepOptions::new()
            .execute_durability(StepDurability::Sync)
            .execute_method_timeout(RENDER_STEP_TIMEOUT)
            .heartbeat_timeout(RENDER_STEP_TIMEOUT)
            .execute_retry(RetryPolicy::new().total_duration(RENDER_RETRY_BUDGET))
            .on_execute_failure_proceed_to(&RecordRenderFailure)
    }

    fn execute(&self, context: &mut Context, input: RenderInput) -> HandlerResult<StepDecision> {
        if context.is_cancelled() {
            return Ok(StepDecision::dead_end());
        }
        let response = self
            .http
            .post(self.endpoint.clone())
            .json(&input.request)
            .send()
            .map_err(HandlerError::from_error)?;
        if response.status() != StatusCode::OK {
            return Err(HandlerError::new(
                "RenderServiceError",
                format!(
                    "render service returned HTTP {}",
                    response.status().as_u16()
                ),
            ));
        }
        let result: RenderResult = response.json().map_err(HandlerError::from_error)?;
        if result.photo_id != input.request.photo.photo_id || result.rendered_file.trim().is_empty()
        {
            return Err(HandlerError::new(
                "InvalidRenderResult",
                "render service returned a mismatched photo ID or an empty file path",
            ));
        }
        RENDERS.report_branch_result(
            context,
            &input.round,
            PhotoOutcome {
                index: input.index,
                result: Ok(result),
            },
        )?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Reports an exhausted render so the order can settle after the other photos finish."
#[derive(Clone)]
struct RecordRenderFailure;

impl Step for RecordRenderFailure {
    type Input = RenderInput;

    fn execute(&self, context: &mut Context, input: RenderInput) -> HandlerResult<StepDecision> {
        let error = context
            .recovery_error()
            .ok_or_else(|| HandlerError::new("MissingRenderFailure", "expected a render error"))?
            .detail()
            .to_owned();
        RENDERS.report_branch_result(
            context,
            &input.round,
            PhotoOutcome {
                index: input.index,
                result: Err(FailedPhoto {
                    line: input.index + 1,
                    photo_id: input.request.photo.photo_id,
                    error,
                }),
            },
        )?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:packing group-label:"Packing"
// dex:explanation text:"Waits for every render and closes the order with its packing summary or failure."
#[derive(Clone)]
struct FinishOrder;

impl Step for FinishOrder {
    type Input = JoinRound;

    fn wait_for(&self, _: &mut Context, round: JoinRound) -> HandlerResult<Wait> {
        Ok(Wait::until(RENDERS.for_all_branches(&round)))
    }

    fn execute(&self, context: &mut Context, round: JoinRound) -> HandlerResult<StepDecision> {
        let mut outcomes = RENDERS.branch_results(context, &round)?;
        outcomes.sort_unstable_by_key(|outcome| outcome.index);
        let mut photos = Vec::with_capacity(outcomes.len());
        let mut failures = Vec::new();
        for (expected_index, outcome) in outcomes.into_iter().enumerate() {
            if outcome.index != expected_index {
                return Ok(StepDecision::force_fail(
                    "missing or duplicate photo outcome",
                ));
            }
            match outcome.result {
                Ok(photo) => photos.push(photo),
                Err(failure) => failures.push(failure),
            }
        }
        if !failures.is_empty() {
            let reason = format!("{} photo render(s) failed", failures.len());
            FAILED_PHOTOS.set(context, failures)?;
            return Ok(StepDecision::force_fail(reason));
        }
        let summary = PackingSummary {
            photo_count: photos.len(),
            photos,
        };
        PACKING_SUMMARY.set(context, summary.clone())?;
        Ok(StepDecision::force_complete(summary))
    }
}
