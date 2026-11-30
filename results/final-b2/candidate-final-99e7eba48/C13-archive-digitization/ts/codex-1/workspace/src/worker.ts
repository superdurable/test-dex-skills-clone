import { createRuntime } from './runtime.js';
const runtime = createRuntime();
try { await runtime.worker.start(); await runtime.worker.waitPullRegistered({timeoutMs: 30_000}); console.log('Worker registered'); }
catch (error) { await runtime.worker.close(); await runtime.client.close(); runtime.cache.close(); throw error; }
let closing = false;
async function close() { if (closing) return; closing = true; await runtime.worker.close(); await runtime.client.close(); runtime.cache.close(); }
process.on('SIGINT', () => { close().catch(console.error); });
process.on('SIGTERM', () => { close().catch(console.error); });
