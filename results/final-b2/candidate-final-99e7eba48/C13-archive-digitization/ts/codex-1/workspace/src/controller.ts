import { setTimeout as delay } from 'node:timers/promises';
import { FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, RpcLockConflictError } from '@superdurable/dex';
import { createRuntime } from './runtime.js';
import { colorDone, colorStopped, ocrDone, ocrStopped, stopRequested, totalBoxes } from './digitization.js';
const [command, id, customerId, boxArgument] = process.argv.slice(2);
if (!id || !['start', 'stop', 'state'].includes(command ?? '')) throw new Error('Usage: controller start ID CUSTOMER BOXES | stop ID | state ID');
const {client, cache, flow} = createRuntime();
try {
 if (command === 'start') {
  const boxes = Number(boxArgument);
  if (!customerId || !Number.isInteger(boxes) || boxes < 1 || boxes > 2000) throw new Error('Provide a customer ID and an integer box count from 1 to 2000');
  const runId = await client.startFlow(flow, id, {customerId, boxes}, {requestId: `digitization:${id}:${encodeURIComponent(customerId)}:${boxes}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW});
  console.log(JSON.stringify({id, runId}));
 } else if (command === 'stop') {
  let done = false;
  for (let attempt = 0; attempt < 20 && !done; attempt++) {
   try { console.log(JSON.stringify({requested: await client.invokeRPC(flow.requestStop, id)})); done = true; }
   catch (e) { if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) { console.log(JSON.stringify({requested: false, reason: 'closed or not found'})); done = true; } else if (!(e instanceof RpcLockConflictError) || attempt === 19) throw e; else await delay(100); }
  }
 } else {
  const [total, stop, ocr, color, ocrEarly, colorEarly] = await client.getAttributes(id, totalBoxes, stopRequested, ocrDone, colorDone, ocrStopped, colorStopped);
  const info = await client.describeFlow(id);
  console.log(JSON.stringify({id, status: info.status, totalBoxes: total ?? null, stopRequested: stop ?? false, ocr: {done: ocr ?? 0, stoppedEarly: ocrEarly ?? false}, color: {done: color ?? 0, stoppedEarly: colorEarly ?? false}}));
 }
} finally { await client.close(); cache.close(); }
