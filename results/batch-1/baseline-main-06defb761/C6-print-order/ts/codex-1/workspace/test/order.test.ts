import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { OrderController } from '../src/controller.js';
import { PrintOrderFlow, type Renderer } from '../src/order.js';

const address = process.env.DEX_FLOW_SERVICE_ADDRESS ?? '127.0.0.1:18801';
test('200 renders run independently; a failed photo alone retries and each result appears once', {timeout: 60_000}, async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let allStarted!: () => void;
  const started = new Promise<void>(resolve => { allStarted = resolve; });
  const calls = new Map<string, number>();
  const render: Renderer = async (photo) => {
    const count = (calls.get(photo.photoId) ?? 0) + 1;
    calls.set(photo.photoId, count);
    if (calls.size === 200) allStarted();
    await gate;
    if (photo.photoId === '0' && count === 1) throw new Error('temporary failure');
    return `result-${photo.photoId}`;
  };
  const flow = new PrintOrderFlow(render);
  const registry = new Registry([flow]);
  const dir = await mkdtemp(join(tmpdir(), 'dex-photos-'));
  const cache = openBlobCache({directory: dir, maxBytes: 64 << 20});
  const worker = new Worker(registry, cache, {serverAddress: address, pull: {maxConcurrentTasks: 201, reservedRpcTasks: 0}});
  const client = new Client(registry, cache, {serverAddress: address});
  try {
    await worker.start(); await worker.waitPullRegistered({timeoutMs: 30_000});
    const controller = new OrderController(client, flow);
    const order = {photos: Array.from({length: 200}, (_, i) => ({photoId: String(i), printSize: '4x6', paperType: 'matte'}))};
    const id = await controller.startOrder(randomUUID(), order);
    const deadline = new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('not all 200 renders started')), 15_000); timer.unref(); });
    await Promise.race([started, deadline]);
    assert.equal((await controller.readOrder(id)).status, 'rendering');
    release();
    const result = await client.waitForFlow(id, 30_000);
    assert.equal(result.status, 'completed');
    const state = await controller.readOrder(id);
    assert.equal(state.status, 'ready');
    if (state.status !== 'ready') throw new Error('missing summary');
    assert.equal(state.packingSummary.photoCount, 200);
    assert.deepEqual(state.packingSummary.photos.map(p => p.result), order.photos.map(p => `result-${p.photoId}`));
    assert.equal(calls.get('0'), 2);
    for (let i = 1; i < 200; i++) assert.equal(calls.get(String(i)), 1);
  } finally {
    release(); await worker.close(); await client.close(); cache.close(); await rm(dir, {recursive: true, force: true});
  }
});
