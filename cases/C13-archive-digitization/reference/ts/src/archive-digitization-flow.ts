/** ArchiveDigitizationFlow: OCR and image clean-up run side by side, box by box, until done or stopped. */

import {
  Attribute,
  StepList,
  StepMovement,
  Timer,
  Wait,
  booleanCodec,
  doubleCodec,
  goTo,
  goToMany,
  gracefulComplete,
  rpc,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { FakeColorCorrectionService, FakeOcrService } from "./digitization-services.js";

export interface DigitizationRequest {
  readonly collectionId: string;
  readonly boxCount: number;
}

export interface BoxPosition {
  readonly collectionId: string;
  readonly boxCount: number;
  readonly boxNumber: number;
}

// Written only by the stop RPC; each kind reads it before its next box.
export const stopRequested = new Attribute("stop-requested", booleanCodec);
// Each kind writes only its own two Attributes, so the kinds never contend.
export const ocrBoxesDone = new Attribute("ocr-boxes-done", doubleCodec);
export const ocrStoppedEarly = new Attribute("ocr-stopped-early", booleanCodec);
export const cleanupBoxesDone = new Attribute("cleanup-boxes-done", doubleCodec);
export const cleanupStoppedEarly = new Attribute("cleanup-stopped-early", booleanCodec);

// The service asks for a 1-minute pause between two boxes of one customer.
const PAUSE_BETWEEN_BOXES_MS = 60_000;
// Longer than the slowest healthy box and shorter than the 30-minute method timeout.
const BOX_CALL_TIMEOUT_MS = 25 * 60_000;

// A box takes 5 to 20 minutes and the service call is silent meanwhile.
const BOX_STEP_OPTIONS: StepOptions = {
  executeMethodTimeoutMs: 30 * 60_000,
  heartbeatTimeoutMs: 30 * 60_000,
  executeRetry: {
    initialIntervalMs: 60_000,
    maximumIntervalMs: 10 * 60_000,
    maximumAttempts: 3,
    totalDurationMs: 2 * 60 * 60_000,
  },
};

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Start text recognition and image clean-up at the first box, side by side."
class StartDigitization implements Step<DigitizationRequest> {
  public getStepType(): string {
    return "StartDigitization";
  }

  public execute(_context: Context, request: DigitizationRequest): StepDecision {
    const firstBox: BoxPosition = { collectionId: request.collectionId, boxCount: request.boxCount, boxNumber: 0 };
    return goToMany(StepMovement.of(RecognizeTextBox, firstBox), StepMovement.of(CleanUpImagesBox, firstBox));
  }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Recognize the text of one box after the pause, unless the archivist asked to stop."
class RecognizeTextBox implements Step<BoxPosition> {
  public constructor(private readonly ocr: FakeOcrService) {}

  public getStepType(): string {
    return "RecognizeTextBox";
  }

  public getStepOptions(): StepOptions {
    return BOX_STEP_OPTIONS;
  }

  public waitFor(_context: Context, box: BoxPosition): Wait {
    if (box.boxNumber === 0) {
      return Wait.skipImmediately();
    }
    return Wait.until(Timer.byDuration(PAUSE_BETWEEN_BOXES_MS));
  }

  public execute(context: Context, box: BoxPosition): StepDecision {
    if (stopRequested.get(context) === true || box.boxNumber >= box.boxCount) {
      ocrStoppedEarly.set(context, box.boxNumber < box.boxCount);
      return gracefulComplete();
    }
    this.ocr.recognizeBox(`${context.flowId}-ocr-${box.boxNumber}`, box.collectionId, box.boxNumber, BOX_CALL_TIMEOUT_MS);
    ocrBoxesDone.set(context, box.boxNumber + 1);
    if (box.boxNumber + 1 >= box.boxCount) {
      return gracefulComplete();
    }
    return goTo(RecognizeTextBox, { ...box, boxNumber: box.boxNumber + 1 });
  }
}

// dex:group group-id:cleanup group-label:"Image clean-up"
// dex:explanation text:"Clean up the images of one box after the pause, unless the archivist asked to stop."
class CleanUpImagesBox implements Step<BoxPosition> {
  public constructor(private readonly colorCorrection: FakeColorCorrectionService) {}

  public getStepType(): string {
    return "CleanUpImagesBox";
  }

  public getStepOptions(): StepOptions {
    return BOX_STEP_OPTIONS;
  }

  public waitFor(_context: Context, box: BoxPosition): Wait {
    if (box.boxNumber === 0) {
      return Wait.skipImmediately();
    }
    return Wait.until(Timer.byDuration(PAUSE_BETWEEN_BOXES_MS));
  }

  public execute(context: Context, box: BoxPosition): StepDecision {
    if (stopRequested.get(context) === true || box.boxNumber >= box.boxCount) {
      cleanupStoppedEarly.set(context, box.boxNumber < box.boxCount);
      return gracefulComplete();
    }
    this.colorCorrection.cleanUpBox(
      `${context.flowId}-cleanup-${box.boxNumber}`,
      box.collectionId,
      box.boxNumber,
      BOX_CALL_TIMEOUT_MS,
    );
    cleanupBoxesDone.set(context, box.boxNumber + 1);
    if (box.boxNumber + 1 >= box.boxCount) {
      return gracefulComplete();
    }
    return goTo(CleanUpImagesBox, { ...box, boxNumber: box.boxNumber + 1 });
  }
}

export class ArchiveDigitizationFlow implements Flow<DigitizationRequest> {
  private readonly startDigitization = new StartDigitization();
  private readonly recognizeTextBox: RecognizeTextBox;
  private readonly cleanUpImagesBox: CleanUpImagesBox;

  public constructor(ocr: FakeOcrService, colorCorrection: FakeColorCorrectionService) {
    this.recognizeTextBox = new RecognizeTextBox(ocr);
    this.cleanUpImagesBox = new CleanUpImagesBox(colorCorrection);
  }

  public getFlowType(): string {
    return "ArchiveDigitizationFlow";
  }

  public getSteps(): StepList<DigitizationRequest> {
    return StepList.startStep(this.startDigitization).otherSteps(this.recognizeTextBox, this.cleanUpImagesBox);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [stopRequested, ocrBoxesDone, ocrStoppedEarly, cleanupBoxesDone, cleanupStoppedEarly],
    };
  }

  /** Records the archivist's stop request; running boxes finish and no new box starts. */
  @rpc()
  public stopDigitization(context: Context): void {
    stopRequested.set(context, true);
  }
}
