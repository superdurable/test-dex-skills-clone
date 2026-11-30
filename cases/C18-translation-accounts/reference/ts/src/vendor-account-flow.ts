/**
 * VendorAccountFlow: one long-lived run per vendor account. A fixed pool of 25 workers takes
 * waiting documents one at a time and runs each as a TranslateDocumentFlow.
 */

import {
  Attribute,
  Channel,
  FlowAlreadyStartedError,
  StepList,
  StepMovement,
  SubFlow,
  SubFlowReusePolicy,
  Wait,
  booleanCodec,
  doubleCodec,
  goTo,
  goToMany,
  gracefulComplete,
  rpc,
  voidCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { DexClientHolder } from "./dex-client-holder.js";
import type { TranslateDocumentFlow } from "./translate-document-flow.js";
import {
  translationDocumentCodec,
  vendorAccountLoadCodec,
  type TranslationDocument,
  type VendorAccountLoad,
} from "./translation-document.js";

/** The vendor allows 25 translations per account at the same time. */
export const TRANSLATION_WORKERS_PER_ACCOUNT = 25;
/** Each account keeps at most 500 documents waiting. */
export const MAX_WAITING_DOCUMENTS = 500;

export const waitingDocuments = new Channel("WaitingDocuments", translationDocumentCodec);
// One notice per worker, so each idle worker can end after the intake closes.
export const intakeClosedNotices = new Channel("IntakeClosedNotices", booleanCodec);
export const intakeClosed = new Attribute("IntakeClosed", booleanCodec);
const startDocumentQueued = new Attribute("StartDocumentQueued", booleanCodec);
export const translationsInProgress = new Attribute("TranslationsInProgress", doubleCodec);

function waitingDocumentCount(context: Context): number {
  return waitingDocuments.size(context) + (startDocumentQueued.get(context) ? 0 : 1);
}

// dex:group group-id:open group-label:"Open intake"
// dex:explanation text:"Queue the document that opened the account and start the 25 translation workers."
class OpenAccountIntake implements Step<TranslationDocument> {
  public readonly inputCodec = translationDocumentCodec;

  public getStepType(): string {
    return "OpenAccountIntake";
  }

  // Same lock as the offer and close RPCs, so a close that arrived before this Step is kept.
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [intakeClosed.lock()] };
  }

  public execute(context: Context, firstDocument: TranslationDocument): StepDecision {
    // Convert the reserved slot into the queued document in this commit.
    waitingDocuments.publish(context, firstDocument);
    startDocumentQueued.set(context, true);
    if (intakeClosed.get(context) === undefined) {
      intakeClosed.set(context, false);
    }
    translationsInProgress.set(context, 0);
    return goToMany(
      ...Array.from({ length: TRANSLATION_WORKERS_PER_ACCOUNT }, () => StepMovement.of(TakeNextDocument, undefined)),
    );
  }
}

// dex:group group-id:translate group-label:"Translate documents"
// dex:explanation text:"Take the oldest waiting document and start its translation, or end once the intake is closed."
class TakeNextDocument implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "TakeNextDocument";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [intakeClosed.lock(), translationsInProgress.lock()] };
  }

  public waitFor(_context: Context, _input: void): Wait {
    // Documents are declared first, so waiting documents are handed back before a worker ends.
    return Wait.anyOf(waitingDocuments.forOne(), intakeClosedNotices.forOne());
  }

  public execute(context: Context, _input: void): StepDecision {
    const document = waitingDocuments.results(context)[0];
    if (document === undefined) {
      return gracefulComplete();
    }
    if (intakeClosed.get(context) === true) {
      return goTo(ReturnDocumentForResubmission, document);
    }
    translationsInProgress.set(context, (translationsInProgress.get(context) ?? 0) + 1);
    return goTo(RunTranslation, document);
  }
}

// dex:group group-id:translate group-label:"Translate documents"
// dex:explanation text:"Run the document's translation job and wait until it ends."
class RunTranslation implements Step<TranslationDocument> {
  public readonly inputCodec = translationDocumentCodec;

  public constructor(private readonly translateDocumentFlow: TranslateDocumentFlow) {}

  public getStepType(): string {
    return "RunTranslation";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [translationsInProgress.lock()] };
  }

  public waitFor(_context: Context, document: TranslationDocument): Wait {
    // A reopened account run generates the same child Flow IDs as the run before it; restart them
    // so a new document is translated instead of reusing an earlier document's completed result.
    return Wait.until(
      SubFlow.run(this.translateDocumentFlow, document, { reusePolicy: SubFlowReusePolicy.ALWAYS_RESTART }),
    );
  }

  public execute(context: Context, _document: TranslationDocument): StepDecision {
    translationsInProgress.set(context, Math.max(0, (translationsInProgress.get(context) ?? 0) - 1));
    // After a close, TakeNextDocument starts no translation: it hands documents back or ends the worker.
    return goTo(TakeNextDocument, undefined);
  }
}

// dex:group group-id:closing group-label:"Close intake"
// dex:explanation text:"Hand a document that was still waiting at the close to a new submission, so it is offered again."
class ReturnDocumentForResubmission implements Step<TranslationDocument> {
  public readonly inputCodec = translationDocumentCodec;

  public constructor(private readonly clientHolder: DexClientHolder) {}

  public getStepType(): string {
    return "ReturnDocumentForResubmission";
  }

  public async execute(context: Context, document: TranslationDocument): Promise<StepDecision> {
    // Stable per account run, so a retried attempt finds the submission it already started.
    const resubmissionFlowId = `${document.submissionNumber}-returned-${context.runId}`;
    try {
      await this.clientHolder
        .getClient()
        .startFlow(this.clientHolder.getSubmitDocumentFlow(), resubmissionFlowId, document);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return goTo(TakeNextDocument, undefined);
  }
}

export class VendorAccountFlow implements Flow<TranslationDocument> {
  private readonly openAccountIntake = new OpenAccountIntake();
  private readonly takeNextDocument = new TakeNextDocument();
  private readonly runTranslation: RunTranslation;
  private readonly returnDocumentForResubmission: ReturnDocumentForResubmission;

  public constructor(clientHolder: DexClientHolder, translateDocumentFlow: TranslateDocumentFlow) {
    this.runTranslation = new RunTranslation(translateDocumentFlow);
    this.returnDocumentForResubmission = new ReturnDocumentForResubmission(clientHolder);
  }

  public getFlowType(): string {
    return "VendorAccountFlow";
  }

  public getSteps() {
    return StepList.startStep(this.openAccountIntake).otherSteps(
      this.takeNextDocument,
      this.runTranslation,
      this.returnDocumentForResubmission,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [intakeClosed, translationsInProgress, startDocumentQueued],
      channels: [waitingDocuments, intakeClosedNotices],
    };
  }

  /** Queues a document; false when 500 are waiting or the intake is closed, so the caller offers it again later. */
  @rpc({ inputCodec: translationDocumentCodec, outputCodec: booleanCodec, lockAttributes: [intakeClosed.lock()] })
  public offerDocument(context: Context, document: TranslationDocument): RPCResult<boolean> {
    if (intakeClosed.get(context) === true) {
      return { output: false };
    }
    if (waitingDocumentCount(context) >= MAX_WAITING_DOCUMENTS) {
      return { output: false };
    }
    waitingDocuments.publish(context, document);
    return { output: true };
  }

  /** Starts no new translation; running ones finish, and then the account run ends. */
  @rpc({ lockAttributes: [intakeClosed.lock()] })
  public closeIntake(context: Context): void {
    if (intakeClosed.get(context) === true) {
      return;
    }
    intakeClosed.set(context, true);
    for (let worker = 0; worker < TRANSLATION_WORKERS_PER_ACCOUNT; worker++) {
      intakeClosedNotices.publish(context, true);
    }
  }

  /** Reads how many documents wait and how many are being translated. */
  @rpc({ outputCodec: vendorAccountLoadCodec })
  public describeAccountLoad(context: Context): RPCResult<VendorAccountLoad> {
    return {
      output: {
        waitingDocuments: waitingDocumentCount(context),
        translationsInProgress: translationsInProgress.get(context) ?? 0,
        intakeClosed: intakeClosed.get(context) === true,
      },
    };
  }
}
