// A fixed parser response for the release handoff regression. Local services
// still receive real HTTP requests. Reject every other external request.
const assert = require('node:assert/strict');
const suite = require('../../../config/evals/task-e2e-retail-v1.json');
const fetchLocal = globalThis.fetch;
const focusByCapability = {
  daily_brief: 'daily_brief',
  traffic_funnel: 'funnel',
  price_inventory: 'price_inventory',
  catalog_structure: 'catalog',
};

if (process.env.DEEPSEEK_API_KEY !== 'offline-handoff-fixture') {
  throw new Error('Handoff replay requires the offline provider fixture');
}
globalThis.fetch = async (input, init) => {
  const url = new URL(input.url ?? input);
  if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return fetchLocal(input, init);
  }
  assert.ok(url.href === 'https://api.deepseek.com/chat/completions', 'Unexpected external destination');
  const body = JSON.parse(await new Response(init?.body ?? input.body).text());
  const name = 'emit_query_rewrite_semantics';
  assert.deepEqual(body.tools.map(tool => tool.function.name), [name]);
  const { normalizedQuery } = JSON.parse(body.messages.findLast(message => message.role === 'user').content);
  const item = suite.cases.find(row => row.question.normalize('NFKC') === normalizedQuery);
  assert.ok(item, 'Expected an unmodified release question');
  const needs = { daily_brief: ['daily_summary'], catalog_structure: ['category_sales'],
    traffic_funnel: ['daily_traffic'], price_inventory: ['inventory_health'] };
  const args = {
    targetCandidates: [], timeRange: null, analysisFocusId: focusByCapability[item.capabilityId],
    displayNeeds: needs[item.capabilityId], outputIntent: 'dashboard', answerOnlyEvidence: null, broadUniverse: false,
    broadUniverseEvidence: null, confidence: 0.95,
  };
  const call = { index: 0, id: 'handoff-parser', type: 'function', function: { name, arguments: JSON.stringify(args) } };
  const chunk = { id: 'handoff-response', model: item.model, choices: [
    { index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' },
  ] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
};
