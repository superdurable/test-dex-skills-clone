import { startController } from '../dist/controller.js';
import assert from 'node:assert/strict';
const c=await startController(process.env.DEX_ADDRESS ?? '127.0.0.1:8801', './.dex-cache');
const gym='smoke-'+crypto.randomUUID();
try {
 console.log('flow',gym,await c.openGym(gym,'open-'+gym));
 let m=await c.registerMember(gym,{cardNumber:' abc-12345 ',name:'A',tier:'basic',waiverSignedDate:'2024-01-01',belayCertified:false}); assert.equal(m.cardNumber,'ABC-12345');
 assert.equal((await c.getMember(gym,'aBc-12345')).name,'A');
 let r=await Promise.allSettled([c.updateMember(gym,{cardNumber:'ABC-12345',expectedVersion:1,changes:{tier:'premium'}}),c.updateMember(gym,{cardNumber:'abc-12345',expectedVersion:1,changes:{belayCertified:true}})]); console.log('updates',r.map(x=>x.status==='fulfilled'?x.value:x.reason.constructor.name));
 for(let i=0;i<105;i++) await c.checkIn(gym,{cardNumber:'abc-12345',time:'2026-11-24T00:00:00Z'});
 let page; const end=Date.now()+30000; do { page=await c.readLog(gym); if(page.pageToken>=105) break; await new Promise(r=>setTimeout(r,20)); } while(Date.now()<end);
 assert.equal(page.pageToken,105); assert.equal(page.entries.length,100); let saved=await c.readLog(gym,page.pageToken); assert.deepEqual(saved,page);
 let older=await c.readLog(gym,page.nextPageToken); assert.equal(older.entries.length,5);
 await c.checkIn(gym,{cardNumber:'abc-12345',time:'2026-11-24T00:00:01Z'});
 do {let p=await c.readLog(gym); if(p.pageToken>=106) break; await new Promise(r=>setTimeout(r,20));}while(Date.now()<end);
 assert.deepEqual(await c.readLog(gym,page.pageToken),page);
 await c.closeGym(gym); console.log('closed', (await c.waitClosed(gym)).status); console.log('OK');
} finally {await c.stop()}
