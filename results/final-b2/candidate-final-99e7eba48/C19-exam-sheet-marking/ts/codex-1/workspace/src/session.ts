import { Attribute, AttributeMap, Channel, IdReusePolicy, LongPollTimeoutError, StepList, StepMovement, Wait, doubleCodec, forceCompleteIfChannelsEmpty, goTo, goToMany, jsonCodec, rpc, voidCodec, type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import { GradingFlow, sheetCodec, type Sheet } from './grading.js';

export interface SessionInput { sheets: Sheet[] }
const inputCodec = jsonCodec<SessionInput>({typeName:'SessionInput', decode:v=>v as SessionInput});
const queue = new Channel('sheets',sheetCodec);
export const seenSheets = new AttributeMap('seenSheets', sheetCodec);
export const sheetKey = (number:string) => Buffer.from(number).toString('base64url');
export const counts = new Attribute('counts',jsonCodec<{waiting:number; active:number; graded:number; ready:boolean}>());
const initial = {waiting:0,active:0,graded:0,ready:false};
export const gradingId = (number:string) => `grading-${Buffer.from(number).toString("base64url")}`;
export interface ClientHolder { client?:Client }

// dex:group group-id:session group-label:"Session"
// dex:explanation text:"Accept the first batch and create ten grading slots."
class OpenSession implements Step<SessionInput> {
 readonly inputCodec=inputCodec;
 getStepType(){return 'OpenSession';}
 getStepOptions():StepOptions{return {executeLockAttributes:[counts.lock()],executeLoadAttributeMaps:[seenSheets]};}
 execute(ctx:Context, input:SessionInput):StepDecision {
  for(const sheet of input.sheets) { queue.publish(ctx,sheet); seenSheets.set(ctx,sheetKey(sheet.gradingNumber),sheet); }
  counts.set(ctx,{waiting:input.sheets.length,active:0,graded:0,ready:true});
  return goToMany(...Array.from({length:10},()=>StepMovement.of(ClaimSheet,undefined)));
 }
}
// dex:group group-id:session group-label:"Session"
// dex:explanation text:"Reserve one sheet in a grading slot."
class ClaimSheet implements Step<void> {
 readonly inputCodec=voidCodec;
 getStepType(){return 'ClaimSheet';}
 getStepOptions():StepOptions{return {executeLockAttributes:[counts.lock()]};}
 waitFor():Wait{return Wait.until(queue.forOne());}
 execute(ctx:Context):StepDecision {
  const sheet=queue.results(ctx)[0]; if(!sheet) throw new Error('Missing sheet');
  const c=counts.get(ctx) ?? initial; counts.set(ctx,{...c,waiting:c.waiting-1,active:c.active+1});
  return goTo(GradeSheet,sheet);
 }
}
// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Start the independently tracked grading job and wait for its result."
class GradeSheet implements Step<Sheet> {
 readonly inputCodec=sheetCodec;
 constructor(private holder:ClientHolder,private grading:GradingFlow){}
 getStepType(){return 'GradeSheet';}
 getStepOptions():StepOptions{return {executeMethodTimeoutMs:14_400_000, heartbeatTimeoutMs:60_000, executeRetry:{maximumAttempts:5,totalDurationMs:72_100_000}};}
 async execute(ctx:AsyncContext,sheet:Sheet):Promise<StepDecision> {
  const client=this.holder.client; if(!client) throw new Error('Client unavailable');
  const id=gradingId(sheet.gradingNumber);
  await client.startFlow(this.grading,id,sheet,{requestId:`initial:${id}`,ignoreAlreadyStarted:true,idReusePolicy:IdReusePolicy.DISALLOW});
  for (;;) {
   try { const result=await client.waitForFlow(id,20_000); if(result.status!=='completed') throw new Error(`Grading ${id} ended ${result.status}`); return goTo(RecordGrade,sheet); }
   catch(e) { if(!(e instanceof LongPollTimeoutError)) throw e; await ctx.recordHeartbeat('waiting'); }
  }
 }
}
// dex:group group-id:session group-label:"Session"
// dex:explanation text:"Record completion and close atomically if no accepted sheets remain."
class RecordGrade implements Step<Sheet> {
 readonly inputCodec=sheetCodec;
 getStepType(){return 'RecordGrade';}
 getStepOptions():StepOptions{return {executeLockAttributes:[counts.lock()]};}
 execute(ctx:Context):StepDecision {
  const c=counts.get(ctx) ?? initial; const next={...c,active:c.active-1,graded:c.graded+1}; counts.set(ctx,next);
  if(next.active===0 && next.waiting===0) return forceCompleteIfChannelsEmpty(null,StepMovement.of(ClaimSheet,undefined),queue);
  return goTo(ClaimSheet,undefined);
 }
}
export class SessionFlow implements Flow<SessionInput> {
 private open=new OpenSession(); private claim=new ClaimSheet(); private grade:GradeSheet; private record=new RecordGrade();
 constructor(holder:ClientHolder, grading:GradingFlow){this.grade=new GradeSheet(holder,grading);}
 getFlowType(){return 'SessionFlow';}
 getSteps(){return StepList.startStep(this.open).otherSteps(this.claim,this.grade,this.record);}
 getPersistenceSchema():PersistenceSchema{return {attributes:[counts,seenSheets],channels:[queue]};}
 @rpc({inputCodec:sheetCodec,lockAttributes:[counts.lock()]})
 submitSheet(ctx:Context,sheet:Sheet):RPCResult<{status:string}> {
  const c=counts.get(ctx) ?? initial;
  if(!c.ready) return {output:{status:'retry'}};
  const prior=seenSheets.get(ctx,sheetKey(sheet.gradingNumber));
  if(prior) return {output:{status:prior.sheet===sheet.sheet?'accepted':'conflict'}};
  if(c.waiting>=2000) return {output:{status:'full'}};
  seenSheets.set(ctx,sheetKey(sheet.gradingNumber),sheet); queue.publish(ctx,sheet); counts.set(ctx,{...c,waiting:c.waiting+1}); return {output:{status:'accepted'}};
 }
 @rpc()
 getCounts(ctx:Context):RPCResult<{waiting:number;active:number;graded:number;ready:boolean}>{return {output:counts.get(ctx) ?? initial};}
}
