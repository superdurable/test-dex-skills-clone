import { createController } from './controller.js';
const controller = await createController(process.env.DEX_ADDRESS ?? '127.0.0.1:8801');
try {
  const input = {hotelCode:'DEMO',roomNumber:'101',status:'clean and vacant' as const,rateClass:'standard',housekeepingNotes:'',lastCleaned:null};
  const first = await controller.register(input);
  console.log('Registered:', first);
  console.log('Registered again:', await controller.register(input));
  const snapshot = await controller.get(input.hotelCode,input.roomNumber);
  const change = {expectedRevision:snapshot.revision,status:'occupied' as const,rateClass:'standard',housekeepingNotes:'Guest checked in',lastCleaned:null};
  console.log('Concurrent changes:', await Promise.all([controller.change(input.hotelCode,input.roomNumber,change),controller.change(input.hotelCode,input.roomNumber,{...change,housekeepingNotes:'Other change'})]));
  console.log('Current:', await controller.get(input.hotelCode,input.roomNumber));
  try { await controller.register({...input, rateClass:'different'}); } catch (error) { console.log('Conflicting registration:', String(error)); }
  const current = await controller.get(input.hotelCode,input.roomNumber);
  try { console.log('Next change:', await controller.waitForChange(input.hotelCode,input.roomNumber,current.revision,2000)); } catch (error) { console.log('Wait ended:', String(error)); }
} finally { await controller.close(); }
