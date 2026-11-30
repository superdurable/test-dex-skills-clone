import { Client, Registry, Worker, openBlobCache, IdReusePolicy, FlowTimeoutPolicy, StopType } from '@superdurable/dex';
import { createHash } from 'node:crypto';
import { FieldworkFlow, fieldworkResult, type FieldworkInput } from './fieldwork.js';
import { StudyFlow, studyInput, studyReport, type StudyInput, type Services } from './study.js';

const address = process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
const fieldwork = new FieldworkFlow();
const services: Services = { fieldwork };
const study = new StudyFlow(services);
const registry = new Registry([fieldwork, study]);
const cache = openBlobCache({ directory: process.env.DEX_CACHE ?? '.dex-cache', maxBytes: 1 << 28 });
const client = new Client(registry, cache, { serverAddress: address });
services.client = client;
const worker = new Worker(registry, cache, { serverAddress: address });
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const timeoutMs = 30 * 24 * 60 * 60_000;
const [command, ...args] = process.argv.slice(2);
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  switch (command) {
    case 'worker':
      console.log(`Worker ready at ${address}`);
      await new Promise<void>(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
      break;
    case 'start-study': {
      const input: StudyInput = JSON.parse(args[0] ?? '{}');
      if (!input.studyNumber || !input.questionnaire || !Array.isArray(input.panels) || input.panels.length < 2 || input.panels.length > 500 || !['full','quick'].includes(input.kind) || input.panels.some(x => typeof x !== 'string' || !x) || new Set(input.panels).size !== input.panels.length) throw new Error('Invalid study: specify studyNumber, questionnaire, kind and 2–500 unique nonempty panels');
      const id = `study-${Buffer.from(input.studyNumber).toString("base64url")}`;
      const run = await client.startFlow(study, id, input, { requestId: `study:${hash(input)}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
      console.log(JSON.stringify({ id, run })); break;
    }
    case 'start-fieldwork':
    case 'retry-fieldwork': {
      const input: FieldworkInput = JSON.parse(args[0] ?? '{}');
      if (!input.fieldworkNumber || !input.panel || !input.questionnaire) throw new Error('fieldworkNumber, panel and questionnaire required');
      const id = input.fieldworkNumber;
      const retry = command === 'retry-fieldwork';
      const run = await client.startFlow(fieldwork, id, input, { requestId: retry ? undefined : `start:${JSON.stringify(input)}`, ignoreAlreadyStarted: !retry, idReusePolicy: retry ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW, timeoutMs, timeoutPolicy: FlowTimeoutPolicy.FAIL });
      console.log(JSON.stringify({ id, run })); break;
    }
    case 'stop-fieldwork':
      if (!args[0]) throw new Error('fieldwork number required');
      await client.stopFlow(args[0], { type: StopType.CANCEL, reason: 'Stopped by fieldwork team' });
      console.log('Stop requested'); break;
    case 'fieldwork': {
      if (!args[0]) throw new Error('fieldwork number required');
      const info = await client.describeFlow(args[0]);
      const [result] = await client.getAttributes(args[0], fieldworkResult);
      console.log(JSON.stringify({ info, result }, null, 2)); break;
    }
    case 'study': {
      if (!args[0]) throw new Error('study number required');
      const id = `study-${Buffer.from(args[0]).toString("base64url")}`;
      const info = await client.describeFlow(id);
      const [input, report] = await client.getAttributes(id, studyInput, studyReport);
      console.log(JSON.stringify({ info, input, report }, null, 2)); break;
    }
    default: throw new Error('Commands: worker, start-study JSON, study NUMBER, start-fieldwork JSON, retry-fieldwork JSON, stop-fieldwork NUMBER, fieldwork NUMBER');
  }
} finally { await worker.close(); await client.close(); cache.close(); }
