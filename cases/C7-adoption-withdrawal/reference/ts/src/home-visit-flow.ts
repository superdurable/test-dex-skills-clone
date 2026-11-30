/** HomeVisitFlow: one home visit, its own tracked job with its own visit number (Flow ID). */

import {
  StepList,
  gracefulComplete,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
} from "@superdurable/dex";

import type { FakeHomeVisitService } from "./visit-service.js";

/** The start input of one home visit. */
export interface HomeVisitRequest {
  readonly applicationNumber: string;
  readonly applicant: string;
  readonly animal: string;
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Ask the visit service for the home visit result and finish with pass or fail."
class RequestHomeVisit implements Step<HomeVisitRequest> {
  public constructor(private readonly visits: FakeHomeVisitService) {}

  public getStepType(): string {
    return "RequestHomeVisit";
  }

  public execute(context: Context, request: HomeVisitRequest): StepDecision {
    // The visit number is the Flow ID, so a retried call books the same visit.
    const result = this.visits.requestHomeVisit(context.flowId, request);
    return gracefulComplete(result);
  }
}

/** Started by an adoption application as a SubFlow, or directly by a partner shelter. */
export class HomeVisitFlow implements Flow<HomeVisitRequest> {
  private readonly requestHomeVisit: RequestHomeVisit;

  public constructor(visits: FakeHomeVisitService) {
    this.requestHomeVisit = new RequestHomeVisit(visits);
  }

  public getFlowType(): string {
    return "HomeVisitFlow";
  }

  public getSteps(): StepList<HomeVisitRequest> {
    return StepList.startStep(this.requestHomeVisit);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {};
  }
}
