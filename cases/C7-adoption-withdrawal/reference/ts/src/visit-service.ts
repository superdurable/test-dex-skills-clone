/** A fake home-visit service that returns a fixed result. */

import type { HomeVisitRequest } from "./home-visit-flow.js";

export type HomeVisitResult = "pass" | "fail";

export class FakeHomeVisitService {
  public constructor(private readonly fixedResult: HomeVisitResult = "pass") {}

  /**
   * Books the visit and returns its result.
   * The visit reference makes a repeated call for the same visit book only one visitor.
   */
  public requestHomeVisit(visitReference: string, request: HomeVisitRequest): HomeVisitResult {
    console.log(`home visit ${visitReference} for ${request.applicant} and ${request.animal}`);
    return this.fixedResult;
  }
}
