import { createAgentSessionFlow, type AgentTurnContext, type DeferredToolCall, type DeferredToolExecution, type DeferredToolOutcome, type ToolTaskPoll, type ToolTaskPollOutcome, type ToolSource, type SourceToolDefinition } from '@superdurable/dex-agents';
import { BuiltinLoopAgentRunner, ScriptedModelClient, contextSummaryInstructions } from '@superdurable/dex-agents/builtin-loop';

const names = ['search_flights', 'read_travel_policy', 'book_flight', 'cancel_booking'] as const;
const tools: SourceToolDefinition[] = names.map(name => ({name, description: name.replaceAll('_', ' '), inputSchema: {type:'object', additionalProperties: true}}));

// These fixed functions stand in for services. They deliberately have no financial effects.
function fixedService(name: string, args: unknown, reference: string): string {
  switch (name) {
    case 'search_flights': return JSON.stringify({flights:[{flight:'DX101', fare:'$500'}]});
    case 'read_travel_policy': return 'Economy class is allowed for standard travel.';
    case 'book_flight': return JSON.stringify({status:'booked', reference, request:args});
    case 'cancel_booking': return JSON.stringify({status:'canceled', reference, request:args});
    default: throw new Error('Unknown tool');
  }
}
class TravelTools implements ToolSource {
  readonly sourceName = 'travel-v1';
  async listTools() { return tools; }
  deferredToolCall(_turn: AgentTurnContext, call: {toolCallId:string; toolName:string; arguments:string; listedTool:SourceToolDefinition}): DeferredToolCall {
    const write = call.toolName === 'book_flight' || call.toolName === 'cancel_booking';
    return {toolCallId:call.toolCallId, toolName:call.toolName, arguments:call.arguments,
      policy:{effect:write ? 'non_idempotent_write' : 'read', requiresApproval:write}, ordered:write};
  }
  async executeDeferredToolCall(call: DeferredToolExecution): Promise<DeferredToolOutcome> {
    return {output:fixedService(call.toolCall.toolName, JSON.parse(call.toolCall.arguments), call.idempotencyKey)};
  }
  async pollToolTask(_poll: ToolTaskPoll): Promise<ToolTaskPollOutcome> { throw new Error('No asynchronous tool tasks'); }
}
function model(name: string) {
  return new ScriptedModelClient(request => {
    if (request.instructions === contextSummaryInstructions) return {text: `Earlier context: ${JSON.stringify(request.inputItems).slice(0, 8000)}`};
    const text = ScriptedModelClient.userTexts(request).at(-1) ?? '';
    const results = ScriptedModelClient.toolResults(request);
    if (results.length) return {text: `${name}: ${results.map(r => r.output).join('; ')}`};
    const match = /^\/(search_flights|read_travel_policy|book_flight|cancel_booking)(?:\s+(.*))?$/.exec(text);
    if (match) {
      try { return {toolCalls:[{toolName:match[1]!, arguments:JSON.parse(match[2] || '{}')}]}; }
      catch { return {text:'Expected a JSON object after the command.'}; }
    }
    return {text:`${name}: ${text}`};
  }, {maxRecordedRequests:0});
}
const fast = model('fast');
const careful = model('careful');
const compaction = {contextWindowTokens: 4096};
const runner = new BuiltinLoopAgentRunner({name:'travel', instructions:'Help employees with travel. Never claim an action succeeded without a tool result.', model:fast, resolveModel: settings => settings.model === 'careful' ? careful : fast, toolSources:[new TravelTools()], compaction});
// Retain the complete transcript; compaction only changes model context.
export const travelFlow = createAgentSessionFlow(runner, 'TravelAssistant', {compaction, retainedMessageLimit:null});
