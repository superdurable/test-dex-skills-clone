import { createInterface } from 'node:readline';
import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { Controller } from './controller.js';
import { GradingFlow } from './grading.js';
import { SessionFlow, type ClientHolder } from './session.js';

const address=process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
const holder:ClientHolder={}; const grading=new GradingFlow(); const session=new SessionFlow(holder,grading);
const registry=new Registry([session,grading]); const cache=openBlobCache({directory:process.env.DEX_CACHE ?? '.dex-cache',maxBytes:1<<28});
const worker=new Worker(registry,cache,{serverAddress:address,pull:{maxConcurrentTasks:32,reservedRpcTasks:4}});
const client=new Client(registry,cache,{serverAddress:address}); holder.client=client;
try { await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000}); } catch(e) { await worker.close(); await client.close(); cache.close(); throw e; }
const controller=new Controller(client,session,grading);
console.error(`Ready on ${address}; enter one JSON command per line.`);
const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
for await (const line of lines) {
 try {
  const c=JSON.parse(line); let result:unknown;
  switch(c.action) {
   case 'start': result=await controller.startSession(c.sessionNumber,{sheets:c.sheets}); break;
   case 'submit': result=await controller.submitSheet(c.sessionNumber,c.sheet); break;
   case 'session': result=await controller.sessionState(c.sessionNumber); break;
   case 'grading': result=await controller.gradingState(c.gradingNumber); break;
   case 'regrade': result=await controller.regrade(c.sessionNumber,c.sheet,c.requestId); break;
   default: throw new Error('Unknown action');
  }
  console.log(JSON.stringify({ok:true,result}));
 } catch(e) { console.log(JSON.stringify({ok:false,error:e instanceof Error?e.message:String(e)})); }
}
await worker.close(); await client.close(); cache.close();
