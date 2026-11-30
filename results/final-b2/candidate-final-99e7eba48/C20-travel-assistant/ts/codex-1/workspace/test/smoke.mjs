import assert from 'node:assert/strict';
import { PrivateDexEngine } from '@superdurable/dex-agents/testing';
import { startController } from '../dist/controller.js';
const engine = await PrivateDexEngine.start();
let app;
try {
  app = await startController(engine.serverAddress, '/tmp/travel-smoke-cache-' + process.pid);
  await app.start('employee');
  const until = async (f) => { const deadline = Date.now() + 30000; while (Date.now() < deadline) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } throw Error('timed out'); };
  await until(() => app.send('employee', '/book DX101'));
  const approval = await until(async () => { const s = await app.snapshot('employee'); if (s.pendingInterrupts.length) console.log(JSON.stringify(s.pendingInterrupts)); return s.pendingInterrupts[0]; });
  assert.equal(await app.approve('employee', approval.interruptId, true), true);
  await until(async () => (await app.history('employee')).messages.some(m => (m.text ?? '').includes('booked')));
  await app.setModel('employee', 'careful');
  await app.send('employee', '/policy');
  await until(async () => (await app.history('employee')).messages.some(m => (m.text ?? '').includes('Careful:')));
  console.log('Dex journey: approval, booking, history and next-turn model passed');
} finally { if (app) await app.close(); await engine.stop(); }
