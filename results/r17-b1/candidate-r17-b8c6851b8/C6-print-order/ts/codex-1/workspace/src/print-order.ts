import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import {
  Attribute,
  ExecuteFailure,
  Join,
  StepList,
  StepMovement,
  Wait,
  forceFail,
  goToMany,
  gracefulComplete,
  joinRoundCodec,
  jsonCodec,
  type Context,
  type Flow,
  type JoinRound,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

export const MAX_PHOTOS = 200;

interface Photo {
  photo_id: string;
  print_size: string;
  paper_type: string;
}

export interface PrintOrder {
  order_number: string;
  photos: Photo[];
}

interface RenderResult {
  photo_id: string;
  rendered_file: string;
}

interface PackingSummary {
  photo_count: number;
  photos: RenderResult[];
}

interface FailedPhoto {
  position: number;
  photo_id: string;
}

type OrderState =
  | { status: "rendering" }
  | { status: "ready"; packing_summary: PackingSummary }
  | { status: "failed"; failed_photos?: FailedPhoto[] };

interface RenderTask {
  order_number: string;
  photo: Photo;
  index: number;
  round: JoinRound;
}

type RenderOutcome =
  | { index: number; result: RenderResult }
  | { index: number; photo_id: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function parseOrder(value: unknown): PrintOrder {
  if (
    !isRecord(value) ||
    !isNonemptyString(value.order_number) ||
    !Array.isArray(value.photos) ||
    value.photos.length < 1 ||
    value.photos.length > MAX_PHOTOS
  ) {
    throw new TypeError("Supply an order_number and between 1 and 200 photos.");
  }

  const photos = value.photos.map((entry: unknown, index: number): Photo => {
    if (
      !isRecord(entry) ||
      !isNonemptyString(entry.photo_id) ||
      !isNonemptyString(entry.print_size) ||
      !isNonemptyString(entry.paper_type)
    ) {
      throw new TypeError(`Photo ${index + 1} requires photo_id, print_size and paper_type.`);
    }
    return {
      photo_id: entry.photo_id,
      print_size: entry.print_size,
      paper_type: entry.paper_type,
    };
  });
  return { order_number: value.order_number, photos };
}

const orderCodec = jsonCodec<PrintOrder>({ typeName: "PrintOrder", decode: parseOrder });
export const orderState = new Attribute("order-state", jsonCodec<OrderState>());
const renderedPhotos = new Join<RenderOutcome>("rendered-photos", jsonCodec<RenderOutcome>());

const CALL_TIMEOUT_MS = 305_000;
const STEP_TIMEOUT_MS = 330_000;
const RETRY_DURATION_MS = 60 * 60_000;

export class RenderService {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL("render/photos", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    if (this.endpoint.protocol !== "http:" && this.endpoint.protocol !== "https:") {
      throw new TypeError("DEX_TEST_SERVICES_URL must be an HTTP(S) URL.");
    }
  }

  async render(task: RenderTask, cancellation: AbortSignal): Promise<RenderResult> {
    const body = JSON.stringify({ order_number: task.order_number, ...task.photo });
    const send = this.endpoint.protocol === "https:" ? httpsRequest : httpRequest;
    const result = await new Promise<unknown>((resolve, reject) => {
      const request = send(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        signal: AbortSignal.any([cancellation, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
      }, (response) => {
        response.on("error", reject);
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`Render service returned HTTP ${response.statusCode}.`));
          return;
        }

        response.setEncoding("utf8");
        let json = "";
        response.on("data", (chunk: string) => { json += chunk; });
        response.on("end", () => {
          try {
            resolve(JSON.parse(json));
          } catch (error) {
            reject(error);
          }
        });
      });
      request.on("error", reject);
      request.end(body);
    });
    if (!isRecord(result) || result.photo_id !== task.photo.photo_id || !isNonemptyString(result.rendered_file)) {
      throw new Error("Render service returned an invalid photo result.");
    }
    return { photo_id: task.photo.photo_id, rendered_file: result.rendered_file };
  }
}

// dex:group group-id:rendering group-label:"Rendering"
// dex:explanation text:"Start independent render branches for every photo in the order."
class DispatchPhotos implements Step<PrintOrder> {
  readonly inputCodec = orderCodec;

  getStepType(): string {
    return "DispatchPhotos";
  }

  execute(context: Context, order: PrintOrder): StepDecision {
    return goToMany(
      ...renderedPhotos.fork(
        context,
        order.photos.map((photo, index) => (round: JoinRound) =>
          StepMovement.of(RenderPhoto, { order_number: order.order_number, photo, index, round }),
        ),
        (round) => StepMovement.of(FinishOrder, round),
      ),
    );
  }
}

// dex:group group-id:rendering group-label:"Rendering"
// dex:explanation text:"Call the render service for one photo and report its result."
class RenderPhoto implements Step<RenderTask> {
  constructor(private readonly service: RenderService) {}

  getStepType(): string {
    return "RenderPhoto";
  }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: STEP_TIMEOUT_MS,
      heartbeatTimeoutMs: STEP_TIMEOUT_MS,
      executeRetry: {
        initialIntervalMs: 1_000,
        maximumIntervalMs: 30_000,
        totalDurationMs: RETRY_DURATION_MS,
      },
      executeFailure: ExecuteFailure.proceedTo(RecordRenderFailure),
    };
  }

  async execute(context: Context, task: RenderTask): Promise<StepDecision> {
    const result = await this.service.render(task, context.cancellationSignal);
    return renderedPhotos.endBranch(context, task.round, { index: task.index, result });
  }
}

// dex:group group-id:rendering group-label:"Rendering"
// dex:explanation text:"Report a photo whose render retries have been exhausted."
class RecordRenderFailure implements Step<RenderTask> {
  getStepType(): string {
    return "RecordRenderFailure";
  }

  execute(context: Context, task: RenderTask): StepDecision {
    return renderedPhotos.endBranch(context, task.round, { index: task.index, photo_id: task.photo.photo_id });
  }
}

// dex:group group-id:packing group-label:"Packing"
// dex:explanation text:"Wait for every photo, then finish with a packing summary or record the failed photos."
class FinishOrder implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;

  getStepType(): string {
    return "FinishOrder";
  }

  waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(renderedPhotos.forAllBranches(round));
  }

  execute(context: Context, round: JoinRound): StepDecision {
    const outcomes = [...renderedPhotos.branchResults(context, round)].sort((a, b) => a.index - b.index);
    if (outcomes.length !== round.branchCount) {
      return forceFail("Render join did not contain one result per photo entry.");
    }
    const photos: RenderResult[] = [];
    const failedPhotos: FailedPhoto[] = [];
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.index !== index) {
        return forceFail("Render join did not contain one result per photo entry.");
      }
      if ("result" in outcome) {
        photos.push(outcome.result);
      } else {
        failedPhotos.push({ position: index + 1, photo_id: outcome.photo_id });
      }
    }

    if (failedPhotos.length > 0) {
      orderState.set(context, { status: "failed", failed_photos: failedPhotos });
      return forceFail("One or more photos could not be rendered.");
    }

    const summary: PackingSummary = { photo_count: photos.length, photos };
    orderState.set(context, { status: "ready", packing_summary: summary });
    return gracefulComplete(summary);
  }
}

export class PhotoPrintOrder implements Flow<PrintOrder> {
  private readonly dispatchPhotos = new DispatchPhotos();
  private readonly renderPhoto: RenderPhoto;
  private readonly recordRenderFailure = new RecordRenderFailure();
  private readonly finishOrder = new FinishOrder();

  constructor(service: RenderService) {
    this.renderPhoto = new RenderPhoto(service);
  }

  getFlowType(): string {
    return "PhotoPrintOrder";
  }

  getSteps(): StepList<PrintOrder> {
    return StepList.startStep(this.dispatchPhotos).otherSteps(
      this.renderPhoto,
      this.recordRenderFailure,
      this.finishOrder,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderState], channels: [renderedPhotos] };
  }
}
