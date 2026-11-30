import { setTimeout as delay } from "node:timers/promises";
import {
  FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  RpcLockConflictError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { isVisitOutcome, visitFlowId, visitStartOptions } from "./home-visit.js";
import type { HomeVisitFlow, VisitOutcome, VisitRequest, VisitSnapshot } from "./home-visit.js";

export interface VisitRun {
  visitNumber: string;
  runId: string;
}

export function sameVisit(a: VisitRequest, b: VisitRequest): boolean {
  return a.visitNumber === b.visitNumber && a.applicationNumber === b.applicationNumber
    && a.applicant === b.applicant && a.animal === b.animal;
}

export function isMissingOrClosed(error: unknown): boolean {
  return error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError
    || error instanceof FlowClosingError;
}

export async function retryLock<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || attempt >= 10) throw error;
      await delay(25 + attempt * 10);
    }
  }
}

export class VisitJobs {
  constructor(private readonly client: () => Client, private readonly flow: HomeVisitFlow) {}

  async start(visit: VisitRequest, requestId: string, previousRunId?: string): Promise<VisitRun> {
    const runId = await this.client().startFlow(
      this.flow, visitFlowId(visit.visitNumber), visit,
      visitStartOptions(visit, requestId, previousRunId),
    );
    return { visitNumber: visit.visitNumber, runId };
  }

  async claim(visit: VisitRequest, requestId: string): Promise<VisitRun | undefined> {
    try {
      return await this.start(visit, requestId);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      return this.findMatching(visit);
    }
  }

  async findMatching(visit: VisitRequest): Promise<VisitRun | undefined> {
    try {
      const existing = await this.read(visit.visitNumber);
      if (!sameVisit(existing, visit)) return undefined;
      return { visitNumber: visit.visitNumber, runId: existing.runId };
    } catch (error) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }

  read(visitNumber: string, runId?: string): Promise<VisitSnapshot> {
    return this.client().invokeRPC(this.flow.readVisit, visitFlowId(visitNumber), runId);
  }

  async outcome(run: VisitRun): Promise<VisitOutcome | "unavailable" | undefined> {
    try {
      const id = visitFlowId(run.visitNumber);
      // This SDK exposes exact-run selection on RPCs. Describe the latest run first
      // so a concurrent terminal commit is visible to the subsequent snapshot read.
      const latest = await this.client().describeFlow(id);
      const snapshot = await this.read(run.visitNumber, run.runId);
      if (isVisitOutcome(snapshot.status)) return snapshot.status;
      if (latest.runId !== run.runId || latest.status !== "running") return "unavailable";
      return undefined;
    } catch (error) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return "unavailable";
      }
      throw error;
    }
  }

  async stop(run: VisitRun): Promise<void> {
    try {
      await retryLock(() => this.client().invokeRPC(
        this.flow.stopVisit, visitFlowId(run.visitNumber), run.runId,
      ));
    } catch (error) {
      if (!isMissingOrClosed(error)) throw error;
      // The exact run may have closed between the status read and this command.
      await this.read(run.visitNumber, run.runId);
    }
  }
}
