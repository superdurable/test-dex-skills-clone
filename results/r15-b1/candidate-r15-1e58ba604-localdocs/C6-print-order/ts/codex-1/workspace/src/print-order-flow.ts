import {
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

import type { RenderService } from "./render-service.js";

export interface Photo {
  photo_id: string;
  print_size: string;
  paper_type: string;
}

export interface Order {
  order_number: string;
  photos: Photo[];
}

export interface RenderResult {
  photo_id: string;
  rendered_file: string;
}

export interface PackingSummary {
  photo_count: number;
  photos: RenderResult[];
}

export class InvalidOrderError extends Error {}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidOrderError("Expected an object");
  }
  return value as Record<string, unknown>;
}

export function orderNumber(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed()) {
    throw new InvalidOrderError("order_number must be a nonempty Unicode string");
  }
  return value;
}

function photoField(photo: Record<string, unknown>, field: keyof Photo): string {
  const value = photo[field];
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed()) {
    throw new InvalidOrderError(`${field} must be a nonempty Unicode string`);
  }
  return value;
}

export function decodeOrder(value: unknown): Order {
  const order = object(value);
  const number = orderNumber(order.order_number);
  if (!Array.isArray(order.photos) || order.photos.length < 1 || order.photos.length > 200) {
    throw new InvalidOrderError("photos must contain between 1 and 200 entries");
  }
  return {
    order_number: number,
    photos: order.photos.map((entry: unknown) => {
      const photo = object(entry);
      return {
        photo_id: photoField(photo, "photo_id"),
        print_size: photoField(photo, "print_size"),
        paper_type: photoField(photo, "paper_type"),
      };
    }),
  };
}

export const orderCodec = jsonCodec<Order>({ typeName: "PrintOrder", decode: decodeOrder });

interface RenderLine {
  orderNumber: string;
  index: number;
  photo: Photo;
  round: JoinRound;
}

type RenderReport =
  | { index: number; status: "rendered"; result: RenderResult }
  | { index: number; status: "failed" };

const renderReports = new Join("photo-render-reports", jsonCodec<RenderReport>());
const RENDER_ATTEMPT_MS = 315_000;
const RENDER_RETRY_BUDGET_MS = 60 * 60_000;

// dex:group group-id:rendering group-label:"Rendering"
// dex:explanation text:"Start a separate render branch for every order line."
class StartRendering implements Step<Order> {
  public readonly inputCodec = orderCodec;

  public getStepType(): string {
    return "StartRendering";
  }

  public execute(context: Context, order: Order): StepDecision {
    return goToMany(
      ...renderReports.fork(
        context,
        order.photos.map((photo, index) => (round: JoinRound) =>
          StepMovement.of(RenderPhoto, { orderNumber: order.order_number, index, photo, round }),
        ),
        (round) => StepMovement.of(FinishOrder, round),
      ),
    );
  }
}

// dex:group group-id:rendering group-label:"Rendering"
// dex:explanation text:"Render one order line with its own retry budget."
class RenderPhoto implements Step<RenderLine> {
  public constructor(private readonly service: RenderService) {}

  public getStepType(): string {
    return "RenderPhoto";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: RENDER_ATTEMPT_MS,
      heartbeatTimeoutMs: RENDER_ATTEMPT_MS,
      executeRetry: { totalDurationMs: RENDER_RETRY_BUDGET_MS },
      executeFailure: ExecuteFailure.proceedTo(RecordRenderFailure),
    };
  }

  public async execute(context: Context, line: RenderLine): Promise<StepDecision> {
    const result = await this.service.render(line.orderNumber, line.photo, context.cancellationSignal);
    return renderReports.endBranch(context, line.round, {
      index: line.index,
      status: "rendered",
      result,
    });
  }
}

// dex:group group-id:rendering group-label:"Rendering"
// dex:explanation text:"Report an exhausted render branch so the other lines can finish independently."
class RecordRenderFailure implements Step<RenderLine> {
  public getStepType(): string {
    return "RecordRenderFailure";
  }

  public execute(context: Context, line: RenderLine): StepDecision {
    return renderReports.endBranch(context, line.round, { index: line.index, status: "failed" });
  }
}

// dex:group group-id:packing group-label:"Packing"
// dex:explanation text:"Wait for every order line, then finish with the packing summary if all renders succeeded."
class FinishOrder implements Step<JoinRound> {
  public readonly inputCodec = joinRoundCodec;

  public getStepType(): string {
    return "FinishOrder";
  }

  public waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(renderReports.forAllBranches(round));
  }

  public execute(context: Context, round: JoinRound): StepDecision {
    const reports = [...renderReports.branchResults(context, round)]
      .sort((left, right) => left.index - right.index);

    if (reports.length !== round.branchCount || reports.some((report, index) => report.index !== index)) {
      return forceFail("Render reports did not match the order lines");
    }

    const photos: RenderResult[] = [];
    const failedLines: number[] = [];
    for (const report of reports) {
      if (report.status === "rendered") {
        photos.push(report.result);
      } else {
        failedLines.push(report.index + 1);
      }
    }

    if (failedLines.length > 0) {
      return forceFail(`Render retries exhausted for order lines ${failedLines.join(", ")}`);
    }

    const summary: PackingSummary = { photo_count: photos.length, photos };
    return gracefulComplete(summary);
  }
}

export class PrintOrderFlow implements Flow<Order> {
  private readonly startRendering = new StartRendering();
  private readonly renderPhoto: RenderPhoto;
  private readonly recordRenderFailure = new RecordRenderFailure();
  private readonly finishOrder = new FinishOrder();

  public constructor(service: RenderService) {
    this.renderPhoto = new RenderPhoto(service);
  }

  public getFlowType(): string {
    return "PrintOrderFlow";
  }

  public getSteps(): StepList<Order> {
    return StepList.startStep(this.startRendering).otherSteps(
      this.renderPhoto,
      this.recordRenderFailure,
      this.finishOrder,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { channels: [renderReports] };
  }
}
