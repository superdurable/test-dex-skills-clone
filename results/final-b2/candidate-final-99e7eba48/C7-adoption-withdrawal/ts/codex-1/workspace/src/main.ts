import { createInterface } from 'node:readline';
import { startController } from './controller.js';
import type { Application, Visit } from './flows.js';
const c = await startController(process.env.DEX_ADDRESS ?? '127.0.0.1:8801');
console.error('ready: enter one JSON command per line');
const lines = createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of lines) {
  try {
    const command = JSON.parse(line) as Record<string, any>;
    let result: unknown;
    switch (command.action) {
      case 'startApplication': result = await c.startApplication(command.application as Application); break;
      case 'withdraw': result = await c.withdraw(command.number, command.reason); break;
      case 'decide': result = await c.decide(command.number, command.decision); break;
      case 'readApplication': result = await c.readApplication(command.number); break;
      case 'startVisit': result = await c.startVisit(command.visit as Visit); break;
      case 'readVisit': result = await c.readVisit(command.number); break;
      case 'stopVisit': result = await c.stopVisit(command.number); break;
      case 'retryVisit': result = await c.retryVisit(command.number); break;
      default: throw new Error('unknown action');
    }
    console.log(JSON.stringify({ok: true, result: result ?? null}, (_key, value) => typeof value === 'bigint' ? value.toString() : value));
  } catch (error) { console.log(JSON.stringify({ok: false, error: error instanceof Error ? error.message : String(error)})); }
}
await c.close();
