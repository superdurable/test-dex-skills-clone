import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startShelter } from '../dist/main.js';
import { appId, visitId } from '../dist/model.js';
const app = await startShelter('127.0.0.1:18801');
const { controller: c, client } = app;
const make = () => { const n = randomUUID(); return { applicationNumber: n, applicant: 'Alex', animal: 'Miso', visitNumber: n }; };
const start = async input => { await c.startApplication(input); await client.waitForStepCompletion(appId(input.applicationNumber), { stepType: 'StartVisit' }, { requestTimeoutMs: 10000 }); };
try {
  const a = make(); await start(a); await c.requestVisitResult(a.visitNumber);
  await client.waitForStepCompletion(appId(a.applicationNumber), { stepType: 'AwaitApplicationEvent' }, { requestTimeoutMs: 10000 });
  assert.equal((await c.getApplication(a.applicationNumber)).status, 'counselor_review');
  await c.decide(a.applicationNumber, 'approved'); await client.waitForFlow(appId(a.applicationNumber), 10000);
  assert.equal((await c.getApplication(a.applicationNumber)).status, 'approved');
  const b = make(); await start(b); await c.withdraw(b.applicationNumber); await client.waitForFlow(appId(b.applicationNumber), 10000);
  const state = await c.getApplication(b.applicationNumber); assert.equal(state.status, 'withdrawn'); assert.equal(state.stoppedVisitNumber, b.visitNumber);
  assert.equal((await client.waitForFlow(visitId(b.visitNumber), 10000)).status, 'terminated');
  console.log('integration journeys passed');
} finally { await app.close(); }
const failureApp = await startShelter('127.0.0.1:18801', async () => 'fail');
try {
  const c = failureApp.controller, client = failureApp.client, x = make();
  await c.startApplication(x);
  await client.waitForStepCompletion(appId(x.applicationNumber), { stepType: 'StartVisit' }, { requestTimeoutMs: 10000 });
  await c.requestVisitResult(x.visitNumber);
  await client.waitForFlow(appId(x.applicationNumber), 10000);
  assert.equal((await c.getApplication(x.applicationNumber)).status, 'declined');
  console.log('failed visit journey passed');
} finally { await failureApp.close(); }
