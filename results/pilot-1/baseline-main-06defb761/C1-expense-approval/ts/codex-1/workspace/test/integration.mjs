import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { ExpenseClaimFlow } from '../dist/claim.js';
import { ClaimController } from '../dist/controller.js';

const payments = new Map(); let calls = 0;
const payroll = async (_claim, reference) => {
  calls++; if (!payments.has(reference)) payments.set(reference, `PAY-${payments.size + 1}`);
  if (calls === 1) throw new Error('simulated timeout after payment');
  return payments.get(reference);
};
const flow = new ExpenseClaimFlow(payroll, 'director');
const registry = new Registry([flow]);
const directory = await mkdtemp(join(tmpdir(), 'expense-test-'));
const cache = openBlobCache({ directory, maxBytes: 64 << 20 });
const options = { serverAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? '127.0.0.1:18801' };
const worker = new Worker(registry, cache, options); const client = new Client(registry, cache, options);
const controller = new ClaimController(client, flow);
const claim = (amountCents) => ({ claimNumber: randomUUID(), employee: 'employee', manager: 'manager', description: 'travel', amountCents });
async function waitFor(number, condition) {
  const until = Date.now() + 15000;
  while (Date.now() < until) { const state = await controller.getClaim(number); if (state && condition(state)) return state; await new Promise(r => setTimeout(r, 100)); }
  throw new Error('timed out waiting for claim');
}
try {
  await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30000 });
  const small = claim(50000); await controller.submitClaim(small);
  const paid = await waitFor(small.claimNumber, s => s.status === 'paid');
  assert.equal(paid.paymentNumber, 'PAY-1'); assert.ok(calls >= 2); assert.equal(payments.size, 1);
  const large = claim(50001); await controller.submitClaim(large);
  const results = await Promise.all(['approved', 'rejected'].map(outcome => controller.decideClaim(large.claimNumber, { actor: 'manager', source: 'manager', outcome })));
  assert.equal(results.filter(r => r.accepted).length, 1);
  const state = await controller.getClaim(large.claimNumber); assert.equal(state.decision.source, 'manager');
  const illegal = await controller.decideClaim(large.claimNumber, { actor: 'director', source: 'finance_director', outcome: 'approved' }); assert.equal(illegal.accepted, false);
  console.log('Integration passed: automatic payment, ambiguous payroll timeout, concurrent decisions, role gating.');
} finally { await worker.close(); await client.close(); cache.close(); await rm(directory, { recursive: true, force: true }); }
