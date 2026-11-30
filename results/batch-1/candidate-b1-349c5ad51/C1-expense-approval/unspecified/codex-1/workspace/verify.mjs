import { startApplication } from './dist/index.js';
import { StepExecutionId, TimerId } from '@superdurable/dex';
import { setTimeout as delay } from 'node:timers/promises';
const a = await startApplication('127.0.0.1:8801');
async function wait(f) { const end=Date.now()+15000; while(Date.now()<end) { const v=await f(); if(v) return v; await delay(50); } throw Error('timed out'); }
async function start() { const n=crypto.randomUUID(); const s=await a.controller.start({claimNumber:n,employee:'emp',manager:'mgr',financeDirector:'dir',amountCents:70000,description:'meal'}); await wait(async()=> (await a.controller.read(n))?.status === 'manager'); return [n,s.flowId]; }
try {
 const [n,id]=await start(); const results=await Promise.all([a.controller.decide(n,{actor:'mgr',source:'manager',approved:true}),a.controller.decide(n,{actor:'mgr',source:'manager',approved:false})]); console.log('race',results); await a.client.waitForFlow(id,15000); console.log('race state',await a.controller.read(n));
 const [n2,id2]=await start(); await wait(async()=> (await a.client.getFlowState(id2)).activeStepExecutions.find(x=>x.stepType==='AwaitManager'&&x.phase==='waiting')); await a.client.skipTimer(id2,StepExecutionId.of('AwaitManager',1),TimerId.byConditionId('manager-deadline')); await wait(async()=> (await a.controller.read(n2))?.status==='finance_director'); console.log('late manager',await a.controller.decide(n2,{actor:'mgr',source:'manager',approved:true})); console.log('director',await a.controller.decide(n2,{actor:'dir',source:'finance_director',approved:false,comment:'No'})); await a.client.waitForFlow(id2,15000); console.log('escalated state',await a.controller.read(n2));
} finally { await a.close(); }
