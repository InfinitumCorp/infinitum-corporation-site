// Pluggable provider registry: validation, ordering, openai + anthropic adapters, failover. fetch is mocked.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseProviders, validateEntry, orderProviders, loadProviders } from '../api/_providers.js';
import { customChat, resetProviderState } from '../api/_provider-chat.js';
import { resetGoogleState } from '../api/_google-ai.js';
import * as run from '../api/run.js';

const ENV = ['AI_PROVIDERS_JSON', 'AI_PROVIDERS_FILE', 'AI_PROVIDER_ORDER', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'MISTRAL_API_KEY', 'ANT_KEY'];
const SAVED = {};
beforeEach(() => { for (const k of ENV) { SAVED[k] = process.env[k]; delete process.env[k]; } resetProviderState(); resetGoogleState(); });
afterEach(() => { for (const k of ENV) { if (SAVED[k] === undefined) delete process.env[k]; else process.env[k] = SAVED[k]; } });

const MISTRAL = { name: 'mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', apiKeyEnv: 'MISTRAL_API_KEY', smart: ['large'], fast: ['small'], priority: 20 };
const ANT = { name: 'claude2', kind: 'anthropic', apiKeyEnv: 'ANT_KEY', smart: ['claude-x'] };
const openaiOk = (t) => new Response(JSON.stringify({ choices: [{ message: { content: t } }], usage: { total_tokens: 2 } }), { status: 200 });

test('parse/validate: good entries, defaults, bad entries skipped with warnings', () => {
  const warns = [];
  const list = parseProviders(JSON.stringify([MISTRAL, ANT, { name: 'x', kind: 'nope' }, { name: 'google', kind: 'openai', baseUrl: 'https://a.b' }, { ...MISTRAL, enabled: false, name: 'off' }, MISTRAL]), (m) => warns.push(m));
  assert.deepEqual(list.map((e) => e.name), ['mistral', 'claude2']);
  assert.equal(list[1].baseUrl, 'https://api.anthropic.com');
  assert.equal(list[1].priority, 50);
  assert.equal(list[1].fast, list[1].smart);
  assert.equal(warns.length, 3); // bad kind, reserved name, duplicate
  assert.deepEqual(parseProviders('not json', () => {}), []);
  assert.equal(validateEntry({ name: 'ol', kind: 'openai', baseUrl: 'http://localhost:11434/v1', smart: 'auto' }).entry.apiKeyEnv, '');
  assert.ok(validateEntry({ name: 'bad', kind: 'openai', baseUrl: 'http://example.com/v1' }).error);
});

test('literal keys are rejected and never logged', () => {
  const secret = 'sk-live-abcdefghijklmnop1234';
  for (const e of [{ ...MISTRAL, apiKey: secret }, { ...MISTRAL, apiKeyEnv: secret }, { ...MISTRAL, apiKeyEnv: 'mistral-key-lower' }, { ...MISTRAL, headers: { authorization: 'Bearer abc' } }, { ...MISTRAL, headers: { 'x-extra': secret } }, { ...MISTRAL, baseUrl: `https://u:p@api.mistral.ai/v1` }]) {
    const warns = [];
    assert.deepEqual(parseProviders(JSON.stringify([e]), (m) => warns.push(m)), []);
    assert.equal(warns.length, 1);
    assert.ok(!warns.join('').includes(secret));
  }
});

test('priority ordering next to built-ins; AI_PROVIDER_ORDER overrides; file source', async () => {
  const entries = parseProviders(JSON.stringify([{ ...MISTRAL, priority: 20 }, { ...MISTRAL, name: 'early', priority: 5 }, { ...MISTRAL, name: 'late', priority: 150 }]));
  assert.deepEqual(orderProviders({}, entries), ['early', 'google', 'mistral', 'anthropic', 'late', 'workers-ai']);
  assert.deepEqual(orderProviders({}, []), ['google', 'anthropic', 'workers-ai']);
  process.env.AI_PROVIDER_ORDER = 'anthropic, mistral';
  assert.deepEqual(orderProviders({}, entries), ['anthropic', 'mistral']);
  delete process.env.AI_PROVIDER_ORDER;
  const loaded = await loadProviders({ AI_PROVIDERS_JSON: JSON.stringify([MISTRAL]), AI_PROVIDERS_FILE: 'p.json' }, { readFile: () => JSON.stringify([ANT, MISTRAL]) });
  assert.deepEqual(loaded.map((e) => e.name), ['mistral', 'claude2']);
});

test('openai adapter: key from env var, model list, auto discovery', async () => {
  process.env.MISTRAL_API_KEY = 'env-key';
  const [entry] = parseProviders(JSON.stringify([MISTRAL]));
  const calls = [];
  const f = async (url, init) => { calls.push({ url, init }); return openaiOk('hi'); };
  const out = await customChat(entry, {}, { system: 's', user: 'u', fetch: f });
  assert.equal(out.model, 'large');
  assert.equal(calls[0].url, 'https://api.mistral.ai/v1/chat/completions');
  assert.equal(calls[0].init.headers.authorization, 'Bearer env-key');
  assert.equal((await out.response.json()).choices[0].message.content, 'hi');
  const [auto] = parseProviders(JSON.stringify([{ name: 'ol', kind: 'openai', baseUrl: 'http://localhost:11434/v1', smart: 'auto' }]));
  const g = async (url, init) => (String(url).endsWith('/models') ? new Response(JSON.stringify({ data: [{ id: 'text-embedding-3' }, { id: 'llama3' }] })) : openaiOk(JSON.parse(init.body).model));
  const o2 = await customChat(auto, {}, { system: 's', user: 'u', fetch: g });
  assert.equal(o2.model, 'llama3');
});

test('anthropic adapter: headers, request shape, JSON and SSE translation', async () => {
  process.env.ANT_KEY = 'ant-env';
  const [entry] = parseProviders(JSON.stringify([ANT]));
  let seen;
  const f = async (url, init) => { seen = { url, init, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ model: 'claude-x', content: [{ type: 'text', text: 'yo' }], usage: { input_tokens: 3, output_tokens: 4 } })); };
  const out = await customChat(entry, {}, { system: 'SYS', user: 'USR', fetch: f });
  assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen.init.headers['x-api-key'], 'ant-env');
  assert.equal(seen.init.headers['anthropic-version'], '2023-06-01');
  assert.deepEqual([seen.body.system, seen.body.messages[0].content], ['SYS', 'USR']);
  const data = await out.response.json();
  assert.equal(data.choices[0].message.content, 'yo');
  assert.equal(data.usage.total_tokens, 7);
  resetProviderState();
  const ev = (o) => `event: x\ndata: ${JSON.stringify(o)}\n\n`;
  const body = ev({ type: 'message_start', message: { usage: { input_tokens: 1 } } }) + ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'a' } }) + ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'b' } }) + ev({ type: 'message_delta', usage: { output_tokens: 2 } }) + ev({ type: 'message_stop' });
  const s = await customChat(entry, {}, { system: 's', user: 'u', stream: true, fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) });
  const raw = await s.response.text();
  const text = raw.split('\n').filter((l) => l.startsWith('data:') && !l.includes('[DONE]')).map((l) => JSON.parse(l.slice(5)).choices[0]?.delta?.content ?? '').join('');
  assert.equal(text, 'ab');
  assert.ok(raw.includes('[DONE]'));
});

test('failover: custom provider fails (and cools down), next provider answers', async () => {
  process.env.MISTRAL_API_KEY = 'k';
  process.env.AI_PROVIDERS_JSON = JSON.stringify([MISTRAL]);
  const realFetch = globalThis.fetch;
  let mistralCalls = 0;
  globalThis.fetch = async () => { mistralCalls++; return new Response('boom', { status: 503 }); };
  try {
    const req = () => new Request('http://x/api/run', { method: 'POST', body: JSON.stringify({ task: 'go' }) });
    const env = { AI: { run: async () => ({ response: 'workers answer' }) } };
    const data = await (await run.POST(req(), env)).json();
    assert.equal(data.output, 'workers answer');
    assert.equal(mistralCalls, 1); // smart list: large
    await run.POST(req(), env);
    assert.equal(mistralCalls, 1); // cooled down
    resetProviderState();
    globalThis.fetch = async () => openaiOk('mistral answer');
    assert.equal((await (await run.POST(req(), env)).json()).output, 'mistral answer');
  } finally { globalThis.fetch = realFetch; }
});
