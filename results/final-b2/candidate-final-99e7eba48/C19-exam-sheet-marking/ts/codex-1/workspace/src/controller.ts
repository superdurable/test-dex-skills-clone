import { FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, RpcLockConflictError, type Client } from '@superdurable/dex';
import { counts, gradingId, seenSheets, sheetKey, SessionFlow, type SessionInput } from './session.js';
import { gradeResult, GradingFlow, type Sheet } from './grading.js';

const sessionId=(n:string)=>`session-${Buffer.from(n).toString("base64url")}`;
function validSheet(s:Sheet):void { if(!s || typeof s.gradingNumber!=='string' || !s.gradingNumber || typeof s.sheet!=='string') throw new TypeError('Each sheet needs a gradingNumber and sheet'); }
export class Controller {
 constructor(private client:Client, private session:SessionFlow, private grading:GradingFlow){}
 async startSession(number:string, input:SessionInput) {
  if(!number || !Array.isArray(input.sheets) || !input.sheets.length || input.sheets.length>2000) throw new TypeError('Provide a session number and 1–2000 initial sheets');
  input.sheets.forEach(validSheet);
  if(new Set(input.sheets.map(s=>s.gradingNumber)).size!==input.sheets.length) throw new TypeError('Grading numbers must be unique');
  return this.client.startFlow(this.session,sessionId(number),input,{requestId:`start:${sessionId(number)}`,idReusePolicy:IdReusePolicy.DISALLOW});
 }
 async submitSheet(number:string,sheet:Sheet) {
  validSheet(sheet);
  for(let i=0;i<20;i++) {
   try { return await this.client.invokeRPCWithOptions(this.session.submitSheet,sessionId(number),sheet,{loadAttributeMapInstances:[seenSheets.load(sheetKey(sheet.gradingNumber))]}); }
   catch(e) {
    if(e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) return {status:'ended'};
    if(!(e instanceof RpcLockConflictError)) throw e;
    await new Promise(resolve=>setTimeout(resolve,25));
   }
  }
  return {status:'retry'};
 }
 async sessionState(number:string) {
  const id=sessionId(number); const [c]=await this.client.getAttributes(id,counts); const info=await this.client.describeFlow(id);
  return {status:info.status,...(c ?? {waiting:0,active:0,graded:0,ready:false})};
 }
 async gradingState(number:string) { const id=gradingId(number); const [result]=await this.client.getAttributes(id,gradeResult); const info=await this.client.describeFlow(id); return {status:info.status,result}; }
 // A regrade is a new run under the same grading number, after the session has ended.
 async regrade(number:string, sheet:Sheet, requestId:string) {
  validSheet(sheet); if(!requestId) throw new TypeError('A unique regrade requestId is required');
  const info=await this.client.describeFlow(sessionId(number)); if(info.status!=='completed') throw new Error('Regrade only after the session completes');
  const [original]=await this.client.getAttributes(sessionId(number),seenSheets.instance(sheetKey(sheet.gradingNumber)));
  if(!original || original.sheet!==sheet.sheet) throw new Error('Sheet does not match this session');
  return this.client.startFlow(this.grading,gradingId(sheet.gradingNumber),sheet,{requestId:`regrade:${requestId}`,ignoreAlreadyStarted:true,idReusePolicy:IdReusePolicy.ALLOW_IF_NOT_RUNNING});
 }
}
