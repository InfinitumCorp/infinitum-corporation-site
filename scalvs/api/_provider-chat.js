// Adapters for registry providers (see _providers.js). The repo's neutral format is the
// OpenAI chat shape: JSON { choices:[{message:{content}}], usage } or SSE of choices[0].delta.content.
// "openai" and "gemini" entries already speak it; "anthropic" is translated both ways.
// The repo sends plain text only (no tool calls), so tool calls are not mapped.

import { cooldownFor, rankModels } from './_google-ai.js';
import { stripThought, stripThoughtStream } from './_thought.js';

const COOLDOWN_MS = 60 * 1000;
const LIST_TTL_MS = 6 * 60 * 60 * 1000;
const NOT_CHAT = /embed|tts|image|whisper|moderation|rerank|dall|audio|transcribe|realtime|vision-only|guard/i;
const FASTISH = /mini|small|flash|lite|haiku|instant|nano|\b8b\b/i;
const cooldown = new Map(); // `${name}:${model}` -> until
const lists = new Map(); // name -> { at, ids }

export function resetProviderState() { cooldown.clear(); lists.clear(); }

export const providerKey = (entry, env) => (entry.apiKeyEnv ? (env?.[entry.apiKeyEnv] || process.env[entry.apiKeyEnv] || '') : '');
// A provider with an apiKeyEnv is only usable once that variable has a value.
export const providerReady = (entry, env) => !entry.apiKeyEnv || Boolean(providerKey(entry, env));

function authHeaders(entry, key) {
  const h = { 'content-type': 'application/json', ...entry.headers };
  if (entry.kind === 'anthropic') { h['anthropic-version'] ||= '2023-06-01'; if (key) h['x-api-key'] = key; } else if (key) h.authorization = `Bearer ${key}`;
  return h;
}

const apiBase = (entry) => (entry.kind === 'anthropic' ? entry.baseUrl.replace(/\/v1$/, '') + '/v1' : entry.baseUrl);

// Model ids for a tier: the configured list, or "auto" = the provider's own /models list.
export async function providerModels(entry, env, tier, fetchFn = fetch) {
  const set = tier === 'fast' ? entry.fast : entry.smart;
  if (set !== 'auto') return set;
  let hit = lists.get(entry.name);
  if (!hit || Date.now() - hit.at > LIST_TTL_MS) {
    let ids = [];
    try {
      const url = entry.kind === 'gemini' ? 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200' : `${apiBase(entry)}/models`;
      const res = await fetchFn(url, { headers: entry.kind === 'gemini' ? { 'x-goog-api-key': providerKey(entry, env) } : authHeaders(entry, providerKey(entry, env)), signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        const data = await res.json();
        if (entry.kind === 'gemini') ids = rankModels(data.models).smart.concat(rankModels(data.models).fast);
        else ids = (Array.isArray(data.data) ? data.data : []).map((m) => String(m?.id || '')).filter((id) => id && !NOT_CHAT.test(id));
      }
    } catch { /* no list: tried again after a minute */ }
    hit = { at: ids.length ? Date.now() : Date.now() - LIST_TTL_MS + COOLDOWN_MS, ids: [...new Set(ids)] };
    lists.set(entry.name, hit);
  }
  const ids = entry.kind === 'gemini' ? hit.ids : hit.ids.slice(0, 12);
  if (entry.kind === 'gemini') return tier === 'fast' ? ids.slice(ids.length >> 1) : ids;
  return tier === 'fast' ? [...ids.filter((i) => FASTISH.test(i)), ...ids.filter((i) => !FASTISH.test(i))].slice(0, 6) : ids.slice(0, 6);
}

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

// Anthropic Messages JSON -> OpenAI chat JSON.
export function anthropicToOpenAI(data) {
  const text = (Array.isArray(data?.content) ? data.content : []).filter((b) => b?.type === 'text').map((b) => b.text).join('');
  const u = data?.usage || {};
  return { model: data?.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: data?.stop_reason || 'stop' }],
    usage: { prompt_tokens: u.input_tokens ?? 0, completion_tokens: u.output_tokens ?? 0, total_tokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0) } };
}

// Anthropic SSE body -> OpenAI-style SSE body.
export function anthropicStream(body) {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      const reader = body.getReader();
      let buf = '';
      const usage = {};
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += (typeof value === 'string' ? value : dec.decode(value, { stream: true })).replace(/\r\n/g, '\n');
          let cut;
          while ((cut = buf.indexOf('\n\n')) >= 0) {
            const line = buf.slice(0, cut).split('\n').find((l) => l.startsWith('data:'));
            buf = buf.slice(cut + 2);
            let d;
            try { d = JSON.parse(line.slice(5)); } catch { continue; }
            if (d.type === 'message_start') Object.assign(usage, d.message?.usage || {});
            else if (d.type === 'message_delta') Object.assign(usage, d.usage || {});
            else if (d.type === 'content_block_delta' && typeof d.delta?.text === 'string') controller.enqueue(enc.encode(sse({ choices: [{ index: 0, delta: { content: d.delta.text } }] })));
            else if (d.type === 'message_stop') {
              const t = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
              controller.enqueue(enc.encode(sse({ choices: [], usage: { prompt_tokens: usage.input_tokens ?? 0, completion_tokens: usage.output_tokens ?? 0, total_tokens: t } })));
              controller.enqueue(enc.encode('data: [DONE]\n\n'));
            }
          }
        }
      } catch { /* upstream broke: end the stream */ }
      try { controller.close(); } catch { /* closed */ }
    },
    cancel() { body.cancel?.().catch?.(() => {}); },
  });
}

function requestFor(entry, model, system, user, maxTokens, stream) {
  if (entry.kind === 'anthropic') return [`${apiBase(entry)}/messages`, { model, max_tokens: maxTokens, stream, system, messages: [{ role: 'user', content: user }] }];
  const messages = /^gemma/.test(model) ? [{ role: 'user', content: `${system}\n\n${user}` }] : [{ role: 'system', content: system }, { role: 'user', content: user }];
  return [`${apiBase(entry)}/chat/completions`, { model, messages, max_tokens: maxTokens, stream }];
}

// Tries the entry's models in order. Returns { model, response } (OpenAI-shaped, response.ok) or null.
export async function customChat(entry, env, { system, user, maxTokens = 1500, stream = false, tier = 'smart', signal, fetch: fetchFn = fetch } = {}) {
  if (!providerReady(entry, env)) return null;
  const key = providerKey(entry, env);
  for (const model of await providerModels(entry, env, tier, fetchFn)) {
    const ck = `${entry.name}:${model}`;
    if ((cooldown.get(ck) || 0) > Date.now()) continue;
    let res;
    try {
      const [url, body] = requestFor(entry, model, system, user, maxTokens, stream);
      const timeout = AbortSignal.timeout(stream ? 120000 : 30000);
      res = await fetchFn(url, { method: 'POST', headers: authHeaders(entry, key), body: JSON.stringify(body), signal: signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout });
    } catch { cooldown.set(ck, Date.now() + COOLDOWN_MS); continue; }
    if (!res.ok) {
      let text = '';
      try { text = await res.text(); } catch { /* ignore */ }
      cooldown.set(ck, Date.now() + cooldownFor(res, text));
      continue;
    }
    const gemma = /gemma/.test(model);
    const type = res.headers.get('content-type') || 'application/json';
    if (stream && res.body) {
      const body = entry.kind === 'anthropic' ? anthropicStream(res.body) : res.body;
      return { model, response: new Response(gemma ? stripThoughtStream(body) : body, { status: 200, headers: { 'content-type': 'text/event-stream' } }) };
    }
    try {
      const data = entry.kind === 'anthropic' ? anthropicToOpenAI(await res.json()) : await res.json();
      const m = data?.choices?.[0]?.message;
      if (m && typeof m.content === 'string' && gemma) m.content = stripThought(m.content);
      return { model, response: new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': type.includes('json') ? type : 'application/json' } }) };
    } catch { cooldown.set(ck, Date.now() + COOLDOWN_MS); }
  }
  return null;
}
