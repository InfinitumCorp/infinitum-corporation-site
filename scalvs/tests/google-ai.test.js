// Google Gemini free-tier provider: ranking, failover, geo-block, absent key. All fetch is mocked.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rankModels, googleChat, googleText, hasGoogle, resetGoogleState } from '../api/_google-ai.js';
import * as run from '../api/run.js';

const gen = ['generateContent'];
const LIST = [
  { name: 'models/gemini-2.5-pro', supportedGenerationMethods: gen },
  { name: 'models/gemini-2.5-flash', supportedGenerationMethods: gen },
  { name: 'models/gemini-3-flash-preview', supportedGenerationMethods: gen },
  { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: gen },
  { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: gen },
  { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: gen },
  { name: 'models/gemini-live-2.5-flash', supportedGenerationMethods: gen },
  { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
  { name: 'models/gemma-3-27b-it', supportedGenerationMethods: gen },
  { name: 'models/gemma-3-4b-it', supportedGenerationMethods: gen },
];

const SAVED = {};
const ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_SMART_MODEL', 'GEMINI_FAST_MODEL', 'GEMINI_MODELS_JSON', 'AI_PROVIDER_ORDER', 'ANTHROPIC_API_KEY'];
beforeEach(() => { for (const k of ENV) { SAVED[k] = process.env[k]; delete process.env[k]; } resetGoogleState(); });
afterEach(() => { for (const k of ENV) { if (SAVED[k] === undefined) delete process.env[k]; else process.env[k] = SAVED[k]; } });

const ok = (content) => new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 3 } }), { status: 200 });
// Mock fetch: model list + a per-model chat script.
function mock(script, { listStatus = 200 } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/models?')) return listStatus === 200 ? new Response(JSON.stringify({ models: LIST })) : new Response('x', { status: listStatus });
    const model = JSON.parse(init.body).model;
    const r = script[model];
    return typeof r === 'function' ? r() : r || new Response('nope', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

test('rankModels: tiers, filters, version and stable preference', () => {
  const { smart, fast } = rankModels(LIST);
  assert.deepEqual(smart, ['gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.5-pro', 'gemma-3-27b-it', 'gemini-2.5-flash-lite', 'gemma-3-4b-it']);
  assert.deepEqual(fast.slice(0, 4), ['gemini-2.5-flash-lite', 'gemma-3-4b-it', 'gemma-3-27b-it', 'gemini-3-flash-preview']);
});

test('no key = provider absent, no network', async () => {
  assert.equal(hasGoogle({}), false);
  const f = mock({});
  assert.equal(await googleChat({}, { system: 's', user: 'u', fetch: f }), null);
  assert.equal(f.calls.length, 0);
});

test('fails over on 429 to the next ranked model', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  const f = mock({
    'gemini-3-flash-preview': new Response('quota', { status: 429, headers: { 'retry-after': '30' } }),
    'gemini-2.5-flash': ok('from flash'),
  });
  const out = await googleText({}, { system: 's', user: 'u', fetch: f });
  assert.equal(out.model, 'gemini-2.5-flash');
  assert.equal(out.text, 'from flash');
  const chat = f.calls.filter((c) => c.url.includes('/openai/chat/completions'));
  assert.equal(chat[0].init.headers.authorization, 'Bearer test-key');
  // pro is cooled down: a second request skips it.
  await googleText({}, { system: 's', user: 'u', fetch: f });
  assert.equal(f.calls.filter((c) => c.url.includes('chat') && JSON.parse(c.init.body).model === 'gemini-3-flash-preview').length, 1);
});

test('gemma gets the system prompt folded into the user message', async () => {
  process.env.GEMINI_API_KEY = 'k';
  process.env.GEMINI_SMART_MODEL = 'gemma-3-27b-it';
  const f = mock({ 'gemma-3-27b-it': ok('hi') });
  await googleText({}, { system: 'SYS', user: 'USR', fetch: f });
  const body = JSON.parse(f.calls.find((c) => c.url.includes('chat')).init.body);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'SYS\n\nUSR' }]);
});

test('geo-block 400 cools Google for the host and returns null', async () => {
  process.env.GEMINI_API_KEY = 'k';
  const f = mock({ 'gemini-3-flash-preview': new Response('{"error":{"message":"User location is not supported for the API use."}}', { status: 400 }) });
  assert.equal(await googleChat({}, { system: 's', user: 'u', fetch: f }), null);
  const before = f.calls.length;
  assert.equal(await googleChat({}, { system: 's', user: 'u', fetch: f }), null);
  assert.equal(f.calls.length, before);
});

test('list failure uses the static fallback', async () => {
  process.env.GEMINI_API_KEY = 'k';
  const f = mock({ 'gemini-flash-latest': ok('fallback') }, { listStatus: 500 });
  const out = await googleText({}, { system: 's', user: 'u', fetch: f });
  assert.equal(out.model, 'gemini-flash-latest');
});

test('/api/run answers from Google first, falls through to Workers AI when Google fails', async () => {
  process.env.GEMINI_API_KEY = 'k';
  process.env.ANTHROPIC_API_KEY = '';
  const realFetch = globalThis.fetch;
  globalThis.fetch = mock({ 'gemini-3-flash-preview': ok('google answer') });
  try {
    const req = () => new Request('http://x/api/run', { method: 'POST', body: JSON.stringify({ task: 'do it' }) });
    const res = await run.POST(req(), {});
    const data = await res.json();
    assert.equal(data.mode, 'live');
    assert.equal(data.output, 'google answer');

    resetGoogleState();
    globalThis.fetch = mock({}); // every Google model 404s
    const ai = { run: async () => ({ response: 'workers answer' }) };
    const res2 = await run.POST(req(), { AI: ai });
    assert.equal((await res2.json()).output, 'workers answer');
  } finally { globalThis.fetch = realFetch; }
});

// ---- Live-test follow-up (3 Dec 2026) ----
const L4 = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-3.8-flash', 'gemini-flash-latest', 'gemini-3.1-pro-preview', 'gemini-pro-latest',
  'gemma-4-31b-it', 'gemma-4-26b-a4b-it', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest',
  'gemini-3-pro-image-preview', 'gemini-3.1-flash-tts', 'nano-banana-pro', 'lyria-3', 'gemini-omni-flash', 'gemini-3-flash-transcribe',
  'gemini-robotics-er', 'gemini-2.5-computer-use', 'antigravity-x', 'deep-research-pro', 'gemini-3-customtools', 'gemini-embedding-001',
  'gemini-3.1-flash-live', 'gemini-audio-flash'].map((n) => ({ name: `models/${n}`, supportedGenerationMethods: gen }));

test('rankModels: non-chat models are filtered; new smart/fast order', () => {
  const { smart, fast } = rankModels(L4);
  for (const bad of ['image', 'tts', 'nano', 'lyria', 'omni', 'transcribe', 'robotics', 'computer-use', 'antigravity', 'deep-research', 'customtools', 'embedding', 'live', 'audio']) {
    assert.ok(![...smart, ...fast].some((id) => id.includes(bad)), bad);
  }
  assert.deepEqual(smart.slice(0, 2).sort(), ['gemini-4-hydrogen', 'gemini-4-neon']);
  assert.deepEqual(smart.slice(2), ['gemini-3.8-flash', 'gemini-flash-latest', 'gemini-3.1-pro-preview', 'gemini-pro-latest', 'gemma-4-31b-it', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemma-4-26b-a4b-it']);
  assert.deepEqual(fast.slice(0, 5), ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemma-4-26b-a4b-it', 'gemma-4-31b-it', 'gemini-3.8-flash']);
});

const withList = (script) => {
  const f = mock(script);
  const inner = f;
  const fn = async (url, init) => (String(url).includes('/models?')
    ? new Response(JSON.stringify({ models: L4 })) : inner(url, init));
  fn.calls = inner.calls;
  return fn;
};
const chatCalls = (f, model) => f.calls.filter((c) => c.url.includes('chat') && JSON.parse(c.init.body).model === model).length;

test('zero-quota 429 cools a model for 24 h; 503 for about a minute', async () => {
  process.env.GEMINI_API_KEY = 'k';
  const f = withList({
    'gemini-4-hydrogen': new Response('unavailable: high demand', { status: 503 }),
    'gemini-4-neon': new Response('unavailable', { status: 503 }),
    'gemini-3.8-flash': new Response('{"error":{"message":"Quota exceeded, limit: 0. Check your plan and billing"}}', { status: 429 }),
    'gemini-flash-latest': ok('flash ok'),
  });
  const t0 = Date.now();
  const out = await googleText({}, { system: 's', user: 'u', fetch: f });
  assert.equal(out.model, 'gemini-flash-latest'); // 503 and zero-quota both failed over
  assert.equal(chatCalls(f, 'gemini-3.8-flash'), 1);
  const realNow = Date.now;
  try {
    Date.now = () => t0 + 5 * 60 * 1000; // 5 min later: 503 models retry, zero-quota stays cooled
    await googleText({}, { system: 's', user: 'u', fetch: f });
    assert.equal(chatCalls(f, 'gemini-4-hydrogen'), 2);
    assert.equal(chatCalls(f, 'gemini-3.8-flash'), 1);
    Date.now = () => t0 + 25 * 3600 * 1000;
    await googleText({}, { system: 's', user: 'u', fetch: f });
    assert.equal(chatCalls(f, 'gemini-3.8-flash'), 2);
  } finally { Date.now = realNow; }
});

test('gemma <thought> block is stripped, streaming and not', async () => {
  process.env.GEMINI_API_KEY = 'k';
  process.env.GEMINI_SMART_MODEL = 'gemma-4-31b-it';
  const out = await googleText({}, { system: 's', user: 'u', fetch: mock({ 'gemma-4-31b-it': ok('<thought>plan it\n</thought>\nFinal answer') }) });
  assert.equal(out.text, 'Final answer');

  resetGoogleState();
  const chunks = ['<tho', 'ught>hid', 'den</thou', 'ght>Hel', 'lo ', 'world'];
  const sse = new Response(new ReadableStream({
    start(c) {
      const e = new TextEncoder();
      for (const t of chunks) c.enqueue(e.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`));
      c.enqueue(e.encode('data: [DONE]\n\n'));
      c.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const hit = await googleChat({}, { system: 's', user: 'u', stream: true, fetch: mock({ 'gemma-4-31b-it': sse }) });
  const raw = await hit.response.text();
  const text = raw.split('\n').filter((l) => l.startsWith('data:') && !l.includes('[DONE]'))
    .map((l) => JSON.parse(l.slice(5)).choices[0].delta.content).join('');
  assert.equal(text, 'Hello world');
  assert.ok(!raw.includes('hidden'));
});
