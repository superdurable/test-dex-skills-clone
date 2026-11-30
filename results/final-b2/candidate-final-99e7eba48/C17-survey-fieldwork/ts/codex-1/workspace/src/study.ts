import { Attribute, type AsyncContext, type Flow, type PersistenceSchema, type Step, type StepDecision, StepList, type StepOptions, jsonCodec, gracefulComplete, goTo, IdReusePolicy, FlowTimeoutPolicy, FlowNotActiveOrNotFoundError, StopType, type Client } from '@superdurable/dex';
import { FieldworkFlow, fieldworkResult, type FieldworkResult } from './fieldwork.js';
import { setTimeout as delay } from 'node:timers/promises';

export interface StudyInput { studyNumber: string; questionnaire: string; kind: 'full' | 'quick'; panels: string[] }
export interface PanelReport { panel: string; fieldworkNumber: string; result?: FieldworkResult; stopped?: boolean; failure?: string }
export interface StudyReport { studyNumber: string; kind: 'full' | 'quick'; panels: PanelReport[] }
export const studyReport = new Attribute('study-report', jsonCodec<StudyReport>());
export const studyInput = new Attribute('study-input', jsonCodec<StudyInput>());
export interface Services { client?: Client; fieldwork: FieldworkFlow }
export const fieldworkNumber = (studyNumber: string, index: number) => `fw-${Buffer.from(studyNumber).toString("base64url")}-${index + 1}`;
const timeout = 30 * 24 * 60 * 60_000;

// dex:group group-id:launch group-label:"Launch"
// dex:explanation text:"Start an independently tracked fieldwork job for each panel."
class LaunchFieldwork implements Step<StudyInput> {
  constructor(private readonly services: Services) {}
  getStepType() { return 'LaunchFieldwork'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 300_000, heartbeatTimeoutMs: 60_000, executeRetry: { maximumAttempts: 10, totalDurationMs: 3_100_000 } }; }
  async execute(ctx: AsyncContext, input: StudyInput): Promise<StepDecision> {
    if (!input.studyNumber || !input.questionnaire || !['full','quick'].includes(input.kind) || input.panels.length < 2 || input.panels.length > 500 || input.panels.some(p => !p) || new Set(input.panels).size !== input.panels.length) throw new Error('Invalid study');
    studyInput.set(ctx, input);
    for (let i = 0; i < input.panels.length; i++) {
      const id = fieldworkNumber(input.studyNumber, i);
      const child = { fieldworkNumber: id, panel: input.panels[i]!, questionnaire: input.questionnaire };
      await this.services.client!.startFlow(this.services.fieldwork, id, child, { requestId: `start:${JSON.stringify(child)}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW, timeoutMs: timeout, timeoutPolicy: FlowTimeoutPolicy.FAIL });
      if (i % 20 === 0) await ctx.recordHeartbeat(i);
    }
    return goTo(ObserveFieldwork, input);
  }
}

// dex:group group-id:observe group-label:"Observe"
// dex:explanation text:"Observe fieldwork outcomes and stop unfinished jobs after a quick-study quorum."
class ObserveFieldwork implements Step<StudyInput> {
  constructor(private readonly services: Services) {}
  getStepType() { return 'ObserveFieldwork'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 32 * 24 * 60 * 60_000, heartbeatTimeoutMs: 60_000, executeRetry: { maximumAttempts: 100, totalDurationMs: 40 * 24 * 60 * 60_000 } }; }
  async execute(ctx: AsyncContext, input: StudyInput): Promise<StepDecision> {
    const client = this.services.client!;
    const checkpoint = ctx.hasLastHeartbeatValue() ? ctx.getLastHeartbeatValue() as { reports: PanelReport[]; quorumReached: boolean } : undefined;
    const reports = checkpoint?.reports ?? input.panels.map((panel, i): PanelReport => ({ panel, fieldworkNumber: fieldworkNumber(input.studyNumber, i) }));
    let quorumReached = checkpoint?.quorumReached ?? false;
    while (true) {
      ctx.cancellationSignal.throwIfAborted();
      for (const report of reports) {
        if (report.result || report.stopped || report.failure) continue;
        const info = await client.describeFlow(report.fieldworkNumber);
        if (info.status !== 'running') {
          const [result] = await client.getAttributes(report.fieldworkNumber, fieldworkResult);
          if (result) report.result = result;
          else if (quorumReached && info.status === 'cancelled') report.stopped = true;
          else report.failure = `Fieldwork ended ${info.status}`;
        }
      }
      const ended = reports.filter(r => r.result || r.failure).length;
      if (input.kind === 'quick' && ended >= Math.ceil(reports.length / 2)) quorumReached = true;
      if (quorumReached) {
        await ctx.recordHeartbeat({ reports, quorumReached });
        for (const report of reports) {
          if (report.result || report.failure || report.stopped) continue;
          try {
            await client.stopFlow(report.fieldworkNumber, { type: StopType.CANCEL, reason: 'Quick study quorum reached' });
          } catch (error) {
            if (!(error instanceof FlowNotActiveOrNotFoundError)) throw error;
          }
          const info = await client.describeFlow(report.fieldworkNumber);
          if (info.status === 'running') continue;
          const [result] = await client.getAttributes(report.fieldworkNumber, fieldworkResult);
          if (result) report.result = result;
          else if (info.status === 'cancelled') report.stopped = true;
          else report.failure = `Fieldwork ended ${info.status}`;
        }
      }
      if (reports.every(r => r.result || r.stopped || r.failure)) {
        const report: StudyReport = { studyNumber: input.studyNumber, kind: input.kind, panels: reports };
        studyReport.set(ctx, report);
        return gracefulComplete(report);
      }
      await ctx.recordHeartbeat({ reports, quorumReached });
      await delay(1000, undefined, { signal: ctx.cancellationSignal });
    }
  }
}
export class StudyFlow implements Flow<StudyInput> {
  private readonly launch: LaunchFieldwork;
  private readonly observe: ObserveFieldwork;
  constructor(services: Services) { this.launch = new LaunchFieldwork(services); this.observe = new ObserveFieldwork(services); }
  getFlowType() { return 'StudyFlow'; }
  getSteps() { return StepList.startStep(this.launch).otherSteps(this.observe); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [studyInput, studyReport] }; }
}
