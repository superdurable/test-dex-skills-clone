import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { PurchaseOrderFlow, orderState, outcomeState, type PurchaseOrder } from './purchase-order.js';

const address = process.env.DEX_SERVER ?? '127.0.0.1:8805';
const flow = new PurchaseOrderFlow();
const registry = new Registry([flow]);
const cache = openBlobCache({ directory: process.env.DEX_CACHE ?? '.dex-cache', maxBytes: 1 << 28 });
const worker = new Worker(registry, cache, { serverAddress: address });
const client = new Client(registry, cache, { serverAddress: address });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const idFor = (id: string) => `purchase-order-${createHash('sha256').update(id).digest('hex')}`;
const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  try {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (path[0] !== 'orders' || path.length > 3) return send(404, { error: 'Not found' });
    let body: any = {};
    if (req.method === 'POST') {
      let data = ''; for await (const chunk of req) { data += chunk; if (data.length > 8192) return send(413, { error: 'Body too large' }); }
      body = JSON.parse(data || '{}');
    }
    if (req.method === 'POST' && path.length === 1) {
      if (!body || !['orderId', 'supplierId', 'goods'].every(k => typeof body[k] === 'string' && body[k].trim().length > 0 && body[k].length <= 200)) return send(400, { error: 'orderId, supplierId and goods are required strings (max 200 characters)' });
      const order: PurchaseOrder = { orderId: body.orderId, supplierId: body.supplierId, goods: body.goods };
      const flowId = idFor(order.orderId);
      const requestId = createHash('sha256').update(JSON.stringify(order)).digest('hex');
      const runId = await client.startFlow(flow, flowId, order, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
      return send(202, { flowId, runId });
    }
    if (path.length < 2 || !path[1]) return send(404, { error: 'Not found' });
    const flowId = idFor(path[1]);
    if (req.method === 'GET' && path.length === 2) {
      const [order, outcome] = await client.getAttributes(flowId, orderState, outcomeState);
      return send(200, { order: order ?? null, status: outcome?.status ?? 'waiting', outcome: outcome ?? null });
    }
    if (req.method === 'POST' && path.length === 3 && ['confirm', 'decline', 'cancel'].includes(path[2])) {
      if (typeof body.note !== 'string' || body.note.trim().length === 0 || body.note.length > 500) return send(400, { error: 'A note of 1–500 characters is required' });
      const action = path[2] === 'confirm' ? flow.confirmPurchaseOrder : path[2] === 'decline' ? flow.declinePurchaseOrder : flow.cancelPurchaseOrder;
      await client.invokeRPC(action, flowId, body.note);
      return send(202, { message: 'Action queued; read the order for the final outcome.' });
    }
    return send(404, { error: 'Not found' });
  } catch (e: unknown) {
    if (e instanceof FlowAlreadyStartedError) return send(409, { error: 'Order ID already exists with a different request' });
    if (e instanceof FlowNotFoundError) return send(404, { error: 'Order not found' });
    if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) return send(409, { error: 'Order is closed or unavailable; read its outcome' });
    if (e instanceof SyntaxError || e instanceof URIError) return send(400, { error: 'Invalid request' });
    console.error(e); return send(500, { error: 'Internal error' });
  }
});
server.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', () => console.log('Controller listening on http://127.0.0.1:' + (process.env.PORT ?? '3000')));
let stopping = false;
async function stop() { if (stopping) return; stopping = true; await new Promise<void>(resolve => server.close(() => resolve())); await worker.close(); await client.close(); cache.close(); }
process.on('SIGINT', () => { stop().catch(console.error); });
process.on('SIGTERM', () => { stop().catch(console.error); });
