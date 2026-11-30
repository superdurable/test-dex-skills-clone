import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, InitialAttribute, Registry, StopType, TimeTravelType, Worker, openBlobCache } from '@superdurable/dex';
import { AdoptionApplicationFlow, HomeVisitFlow, applicationData, applicationId, applicationStatus, stoppedVisit, visitData, visitId, visitOptions, visitStatus, wire, type Application, type Visit } from './flows.js';

export async function startController(serverAddress = '127.0.0.1:8801') {
  const application = new AdoptionApplicationFlow(); const visit = new HomeVisitFlow();
  const registry = new Registry([application, visit]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? '/tmp/shelter-dex-blobs', maxBytes: 100_000_000 });
  const client = new Client(registry, cache, { serverAddress });
  wire({ client, application, visit });
  const worker = new Worker(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({timeoutMs: 30000}); }
  catch (e) { await worker.close(); await client.close(); cache.close(); throw e; }
  return {
    async startApplication(a: Application) {
      if (!a.applicationNumber || !a.applicant || !a.animal || !a.visitNumber) throw new Error('all application fields are required');
      return client.startFlow(application, applicationId(a.applicationNumber), a, { idReusePolicy: IdReusePolicy.DISALLOW, requestId: `application-start:${JSON.stringify(a)}`, ignoreAlreadyStarted: true, attributes: [InitialAttribute.of(applicationData, a), InitialAttribute.of(applicationStatus, 'received')] });
    },
    async withdraw(number: string, reason = 'applicant withdrew') {
      try { await client.invokeRPC(application.withdrawApplication, applicationId(number), reason); }
      catch (e) { if (!(e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError)) throw e; }
    },
    async decide(number: string, result: 'approve' | 'decline') { await client.invokeRPC(application.decideApplication, applicationId(number), result); },
    async readApplication(number: string) { const [data, status, stoppedVisitNumber] = await client.getAttributes(applicationId(number), applicationData, applicationStatus, stoppedVisit); return { data, status, stoppedVisitNumber }; },
    async startVisit(v: Visit) { if (!v.visitNumber || !v.applicant || !v.animal || v.applicationNumber) throw new Error('independent visits require visitNumber, applicant, animal and no applicationNumber'); return client.startFlow(visit, visitId(v.visitNumber), v, visitOptions(v)); },
    async stopVisit(number: string) { await client.stopFlow(visitId(number), {type: StopType.CANCEL, reason: 'visit stopped by staff'}); },
    async retryVisit(number: string) { return client.timeTravel(visitId(number), {type: TimeTravelType.BEGINNING, reason: 'staff retry'}); },
    async readVisit(number: string) { const [data, status] = await client.getAttributes(visitId(number), visitData, visitStatus); const info = await client.describeFlow(visitId(number)); return { data, status, info }; },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}
