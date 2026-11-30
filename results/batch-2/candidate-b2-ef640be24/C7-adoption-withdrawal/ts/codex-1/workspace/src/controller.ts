import { Client, IdReusePolicy, InitialAttribute, type FlowNotActiveOrNotFoundError } from '@superdurable/dex';
import { AdoptionFlow, appState } from './adoption.js';
import { HomeVisitFlow, type Dependencies, startVisit, visitState } from './visit.js';
import { appId, visitId, type ApplicationInput, type Decision, type VisitInput } from './model.js';
export class ShelterController {
  constructor(private client: Client, private adoption: AdoptionFlow, private visit: HomeVisitFlow, private deps: Dependencies) {}
  async startApplication(input: ApplicationInput) {
    for (const value of Object.values(input)) if (typeof value !== 'string' || !value.trim()) throw new TypeError('All application fields are required');
    await this.client.startFlow(this.adoption, appId(input.applicationNumber), input, { requestId: `application-start:${JSON.stringify(input)}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW, attributes: [InitialAttribute.of(appState, { ...input, status: 'starting' })] });
    return { applicationNumber: input.applicationNumber, visitNumber: input.visitNumber };
  }
  withdraw(applicationNumber: string) { return this.client.invokeRPC(this.adoption.withdrawApplication, appId(applicationNumber)); }
  decide(applicationNumber: string, decision: Decision) { return this.client.invokeRPC(this.adoption.decideApplication, appId(applicationNumber), decision); }
  async getApplication(applicationNumber: string) { const [state] = await this.client.getAttributes(appId(applicationNumber), appState); return state; }
  startVisit(input: VisitInput) { if (!input.visitNumber) throw new TypeError('visitNumber is required'); return startVisit(this.deps, input); }
  requestVisitResult(visitNumber: string) { return this.client.invokeRPC(this.visit.requestVisitResult, visitId(visitNumber)); }
  async getVisit(visitNumber: string) { const [state] = await this.client.getAttributes(visitId(visitNumber), visitState); return state; }
  stopVisit(visitNumber: string) { return this.client.stopFlow(visitId(visitNumber)); }
}
