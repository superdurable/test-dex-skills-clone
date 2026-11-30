use std::{
    env,
    error::Error,
    sync::{LazyLock, OnceLock},
    time::{Duration, SystemTime},
};

use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, Join, JoinRound, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use reqwest::{Url, blocking::Client};
use serde::{Deserialize, Serialize};

pub(crate) const MAX_PHOTOS: usize = 200;
const RENDER_TIMEOUT: Duration = Duration::from_secs(305);
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(310);
const RETRY_WINDOW: Duration = Duration::from_secs(3600);

pub(crate) static ORDER_STATE: LazyLock<Attribute<OrderState>> =
    LazyLock::new(|| Attribute::new("order-state"));
static PHOTO_RESULTS: LazyLock<Join<PhotoReport>> = LazyLock::new(|| Join::new("photo-results"));

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct OrderRequest {
    pub(crate) order_number: String,
    pub(crate) photos: Vec<Photo>,
}

impl OrderRequest {
    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.order_number.trim().is_empty() {
            return Err("order_number must be nonempty".into());
        }
        if !(1..=MAX_PHOTOS).contains(&self.photos.len()) {
            return Err(format!("an order must contain 1–{MAX_PHOTOS} photos"));
        }
        for (index, photo) in self.photos.iter().enumerate() {
            if [&photo.photo_id, &photo.print_size, &photo.paper_type]
                .iter()
                .any(|field| field.trim().is_empty())
            {
                return Err(format!(
                    "photo {} requires a nonempty photo_id, print_size, and paper_type",
                    index + 1
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Photo {
    photo_id: String,
    print_size: String,
    paper_type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct RenderResult {
    photo_id: String,
    rendered_file: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct PackingSummary {
    photo_count: usize,
    photos: Vec<RenderResult>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum OrderState {
    Rendering,
    Ready { packing_summary: PackingSummary },
    Failed { error: String },
}

#[derive(Serialize)]
struct RenderRequest<'a> {
    order_number: &'a str,
    #[serde(flatten)]
    photo: &'a Photo,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct RenderJob {
    index: usize,
    order_number: String,
    photo: Photo,
    round: JoinRound,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct PhotoReport {
    index: usize,
    result: Result<RenderResult, String>,
}

struct RenderService {
    http: Client,
    endpoint: Url,
}

static RENDER_SERVICE: OnceLock<RenderService> = OnceLock::new();

pub(crate) fn configure_render_service() -> Result<(), Box<dyn Error>> {
    let mut endpoint = Url::parse(&env::var("DEX_TEST_SERVICES_URL")?)?;
    if !matches!(endpoint.scheme(), "http" | "https")
        || endpoint.host_str().is_none()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
    {
        return Err("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL".into());
    }
    endpoint
        .path_segments_mut()
        .map_err(|_| "invalid render service base URL")?
        .pop_if_empty()
        .extend(["render", "photos"]);

    let http = Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()?;
    RENDER_SERVICE
        .set(RenderService { http, endpoint })
        .map_err(|_| "render service is already configured")?;
    Ok(())
}

pub(crate) struct PrintOrder;

impl Flow for PrintOrder {
    type StartInput = OrderRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&DispatchPhotos)
            .and(&RenderPhoto)
            .and(&RecordRenderFailure)
            .and(&PackOrder)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ORDER_STATE)
            .join(&PHOTO_RESULTS)
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Start one render branch per photo and a packing join."
struct DispatchPhotos;

impl Step for DispatchPhotos {
    type Input = OrderRequest;

    fn execute(&self, context: &mut Context, order: OrderRequest) -> HandlerResult<StepDecision> {
        if let Err(error) = order.validate() {
            ORDER_STATE.set(
                context,
                OrderState::Failed {
                    error: error.clone(),
                },
            )?;
            return Ok(StepDecision::force_fail(error));
        }

        let branches = order
            .photos
            .into_iter()
            .enumerate()
            .map(|(index, photo)| {
                let order_number = order.order_number.clone();
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RenderPhoto,
                        RenderJob {
                            index,
                            order_number,
                            photo,
                            round: round.clone(),
                        },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = PHOTO_RESULTS.fork(context, branches, |round| {
            StepMovement::to(&PackOrder, round)
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Render one photo with an independent retry budget."
struct RenderPhoto;

impl Step for RenderPhoto {
    type Input = RenderJob;

    fn options(&self) -> StepOptions<RenderJob> {
        StepOptions::new()
            .execute_method_timeout(ATTEMPT_TIMEOUT)
            .heartbeat_timeout(ATTEMPT_TIMEOUT)
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .maximum_interval(Duration::from_secs(30))
                    .total_duration(RETRY_WINDOW),
            )
            .on_execute_failure_proceed_to(&RecordRenderFailure)
    }

    fn execute(&self, context: &mut Context, job: RenderJob) -> HandlerResult<StepDecision> {
        // A queued retry can be dispatched after Dex's retry window has expired.
        let elapsed = SystemTime::now()
            .duration_since(context.first_attempt_at())
            .unwrap_or_default();
        let remaining = RETRY_WINDOW.saturating_sub(elapsed);
        if remaining.is_zero() {
            PHOTO_RESULTS.report_branch_result(
                context,
                &job.round,
                PhotoReport {
                    index: job.index,
                    result: Err(format!(
                        "photo {} exhausted its render window",
                        job.photo.photo_id
                    )),
                },
            )?;
            return Ok(StepDecision::dead_end());
        }

        let service = RENDER_SERVICE.get().ok_or_else(|| {
            HandlerError::new(
                "RenderServiceUnconfigured",
                "render service must be configured",
            )
        })?;
        let rendered: RenderResult = service
            .http
            .post(service.endpoint.clone())
            .timeout(remaining.min(RENDER_TIMEOUT))
            .json(&RenderRequest {
                order_number: &job.order_number,
                photo: &job.photo,
            })
            .send()
            .and_then(reqwest::blocking::Response::error_for_status)
            .and_then(reqwest::blocking::Response::json)
            .map_err(HandlerError::from_error)?;
        if rendered.photo_id != job.photo.photo_id || rendered.rendered_file.trim().is_empty() {
            return Err(HandlerError::new(
                "InvalidRenderResult",
                format!("invalid render result for photo {}", job.photo.photo_id),
            ));
        }

        PHOTO_RESULTS.report_branch_result(
            context,
            &job.round,
            PhotoReport {
                index: job.index,
                result: Ok(rendered),
            },
        )?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Report an exhausted render branch while other photos continue."
struct RecordRenderFailure;

impl Step for RecordRenderFailure {
    type Input = RenderJob;

    fn execute(&self, context: &mut Context, job: RenderJob) -> HandlerResult<StepDecision> {
        PHOTO_RESULTS.report_branch_result(
            context,
            &job.round,
            PhotoReport {
                index: job.index,
                result: Err(format!(
                    "photo {} (entry {}) could not be rendered within its retry budget",
                    job.photo.photo_id,
                    job.index + 1
                )),
            },
        )?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:packing group-label:"Packing"
// dex:explanation text:"Wait for every photo and finish the order with its packing summary."
struct PackOrder;

impl Step for PackOrder {
    type Input = JoinRound;

    fn wait_for(&self, _: &mut Context, round: JoinRound) -> HandlerResult<Wait> {
        Ok(Wait::until(PHOTO_RESULTS.for_all_branches(&round)))
    }

    fn execute(&self, context: &mut Context, round: JoinRound) -> HandlerResult<StepDecision> {
        let mut reports = PHOTO_RESULTS.branch_results(context, &round)?;
        reports.sort_unstable_by_key(|report| report.index);
        let photos: Vec<RenderResult> =
            match reports.into_iter().map(|report| report.result).collect() {
                Ok(photos) => photos,
                Err(error) => {
                    ORDER_STATE.set(
                        context,
                        OrderState::Failed {
                            error: error.clone(),
                        },
                    )?;
                    return Ok(StepDecision::force_fail(error));
                }
            };
        let packing_summary = PackingSummary {
            photo_count: photos.len(),
            photos,
        };
        ORDER_STATE.set(
            context,
            OrderState::Ready {
                packing_summary: packing_summary.clone(),
            },
        )?;
        Ok(StepDecision::graceful_complete(packing_summary))
    }
}
