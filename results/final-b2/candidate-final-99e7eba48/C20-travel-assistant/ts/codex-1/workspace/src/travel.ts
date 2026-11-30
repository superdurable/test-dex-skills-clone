import { createAgentSessionFlow } from '@superdurable/dex-agents';
import { BuiltinLoopAgentRunner, ScriptedModelClient, functionTool, type ModelRequest } from '@superdurable/dex-agents/builtin-loop';

// Fixed services: a real service must durably deduplicate the supplied reference.
const searchFlights = async () => ({ flight: 'DX101', route: 'SFO-JFK', fareUSD: 300 });
const readPolicy = async () => 'Economy class is required for domestic travel.';
const bookFlight = async (flight: string, reference: string) => ({ status: 'booked', flight, reference });
const cancelBooking = async (booking: string, reference: string) => ({ status: 'cancelled', booking, reference });
const schema = (name: string) => ({ type: 'object', properties: { [name]: { type: 'string', minLength: 1 } }, required: [name], additionalProperties: false });
const tools = [
  functionTool<Record<string, never>>({ name: 'search_flights', description: 'Search for flights', parameters: { type: 'object', properties: {}, additionalProperties: false }, effect: 'read', execute: searchFlights }),
  functionTool<Record<string, never>>({ name: 'read_travel_policy', description: 'Read company travel policy', parameters: { type: 'object', properties: {}, additionalProperties: false }, effect: 'read', execute: readPolicy }),
  functionTool<{ flight: string }>({ name: 'book_flight', description: 'Book the specified flight and charge the company card', parameters: schema('flight'), effect: 'non_idempotent_write', requiresApproval: true, execute: ({ flight }, ctx) => bookFlight(flight, ctx.idempotencyKey) }),
  functionTool<{ booking: string }>({ name: 'cancel_booking', description: 'Cancel the specified booking and credit the company card', parameters: schema('booking'), effect: 'non_idempotent_write', requiresApproval: true, execute: ({ booking }, ctx) => cancelBooking(booking, ctx.idempotencyKey) }),
];

// A deterministic stand-in, not a general-purpose language model. Commands make the demo testable.
function demoModel(label: string) {
  return new ScriptedModelClient((request: ModelRequest) => {
    const results = ScriptedModelClient.toolResults(request);
    if (results.length) return { text: `${label}: ${results.map(r => r.output).join('; ')}` };
    const text = ScriptedModelClient.userTexts(request).at(-1) ?? '';
    const [command, ...rest] = text.trim().split(/\s+/);
    const argument = rest.join(' ');
    if (command === '/search') return { toolCalls: [{ toolName: 'search_flights' }] };
    if (command === '/policy') return { toolCalls: [{ toolName: 'read_travel_policy' }] };
    if (command === '/book' && argument) return { toolCalls: [{ toolName: 'book_flight', arguments: { flight: argument } }] };
    if (command === '/cancel' && argument) return { toolCalls: [{ toolName: 'cancel_booking', arguments: { booking: argument } }] };
    return { text: `${label}: Use /search, /policy, /book FLIGHT or /cancel BOOKING.` };
  }, { maxRecordedRequests: 0 });
}
const fast = demoModel('Fast');
const careful = demoModel('Careful');
const runner = new BuiltinLoopAgentRunner({ name: 'travel', instructions: 'Help the employee with travel. Never book or cancel without approval.', model: fast, resolveModel: settings => settings.model === 'careful' ? careful : fast, tools });
export const travelFlow = createAgentSessionFlow(runner, 'EmployeeTravelAssistant', {
  compaction: { contextWindowTokens: 8000, triggerRatio: 0.8, retainedRatio: 0.3 },
  retainedMessageLimit: null,
});
