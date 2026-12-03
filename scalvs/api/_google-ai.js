// Google Gemini API free tier (Google AI Studio key, project on theinfinitumcorp@gmail.com).
// "auto/best" model choice: the model list is fetched and ranked, never hard-coded.
// Free-tier quota is per Google project, so any failure cools that model down and the
// next ranked Google model is tried before the caller falls back to its other providers.

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const LIST_TTL_MS = 6 * 60 * 60 * 1000;
const COOLDOWN_MS = 60 * 1000;
const GEO_COOLDOWN_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 30000;
const STATIC_FALLBACK = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
const EXCLUDE = /embed|tts|image|audio|live|robotics|computer-use|aqa|imagen|veo|transcribe/i;

let listCache = null; // { at, models: string[] }
const cooldown = new Map(); // model -> until (ms)
let geoBlockedUntil = 0;

export function resetGoogleState() {
  listCache = null;
  cooldown.clear();
  geoBlockedUntil = 0;
}

export const googleKey = (env) => process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || env?.GEMINI_API_KEY || env?.GOOGLE_API_KEY || '';
export const hasGoogle = (env) => Boolean(googleKey(env));

const num = (s) => Number.parseFloat(s) || 0;
const isStable = (id) => !/preview|exp|-\d{2}-\d{2}/i.test(id);

function classify(id) {
  let m;
  if ((m = /^gemini-(\d+(?:\.\d+)?)-pro/.exec(id))) return { family: 'pro', version: num(m[1]) };
  if ((m = /^gemini-(\d+(?:\.\d+)?)-flash-lite/.exec(id))) return { family: 'lite', version: num(m[1]) };
  if ((m = /^gemini-(\d+(?:\.\d+)?)-flash/.exec(id))) return { family: 'flash', version: num(m[1]) };
  if (/^gemini-pro-latest/.test(id)) return { family: 'pro', version: 0 };
  if (/^gemini-flash-lite-latest/.test(id)) return { family: 'lite', version: 0 };
  if (/^gemini-flash-latest/.test(id)) return { family: 'flash', version: 0 };
  if ((m = /^gemma-(\d+)[a-z]*-?(\d+)?b?/.exec(id))) {
    const size = /(\d+)b/.exec(id);
    return { family: 'gemma', version: num(m[1]), size: size ? num(size[1]) : 0 };
  }
  return null;
}

const byNewest = (a, b) => (b.version - a.version) || (Number(b.stable) - Number(a.stable)) || ((b.size || 0) - (a.size || 0));

// Rank usable model ids into smart ("best") and fast ("auto") tiers.
export function rankModels(list) {
  const entries = [];
  for (const m of Array.isArray(list) ? list : []) {
    const id = String(m?.name || '').replace(/^models\//, '');
    if (!id || EXCLUDE.test(id)) continue;
    if (!Array.isArray(m.supportedGenerationMethods) || !m.supportedGenerationMethods.includes('generateContent')) continue;
    const c = classify(id);
    if (c) entries.push({ id, stable: isStable(id), ...c });
  }
  const of = (family) => entries.filter((e) => e.family === family).sort(byNewest).map((e) => e.id);
  const uniq = (ids) => [...new Set(ids)];
  return {
    smart: uniq([...of('pro'), ...of('flash'), ...of('gemma')]),
    fast: uniq([...of('lite'), ...of('flash'), ...of('gemma')]),
  };
}

function pinned(tier) {
  const v = tier === 'fast' ? process.env.GEMINI_FAST_MODEL : process.env.GEMINI_SMART_MODEL;
  return v ? v.replace(/^models\//, '') : '';
}

async function loadModels(env, tier, fetchFn) {
  const now = Date.now();
  if (!listCache || now - listCache.at > LIST_TTL_MS) {
    try {
      const res = await fetchFn(`${BASE}/models?pageSize=200`, {
        headers: { 'x-goog-api-key': googleKey(env) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      const ranked = rankModels(data.models);
      if (!ranked.smart.length) throw new Error('no models');
      listCache = { at: now, ranked };
    } catch {
      let fallback = null;
      try { fallback = JSON.parse(process.env.GEMINI_MODELS_JSON || 'null'); } catch { /* ignore */ }
      const ids = Array.isArray(fallback) && fallback.length ? fallback.map(String) : STATIC_FALLBACK;
      // Do not cache a failed list call for long.
      listCache = { at: now - LIST_TTL_MS + 60 * 1000, ranked: { smart: ids, fast: ids } };
    }
  }
  const list = listCache.ranked[tier === 'fast' ? 'fast' : 'smart'];
  const pin = pinned(tier);
  return pin ? [pin, ...list.filter((id) => id !== pin)] : list;
}

const isGemma = (id) => /^gemma/.test(id);

function buildMessages(model, system, user) {
  // Gemma models reject system instructions on the Gemini API.
  if (isGemma(model)) return [{ role: 'user', content: `${system}\n\n${user}` }];
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

function retryAfterMs(res) {
  const v = Number(res.headers?.get?.('retry-after'));
  return Number.isFinite(v) && v > 0 ? Math.min(v * 1000, 60 * 60 * 1000) : COOLDOWN_MS;
}

// Tries ranked Google models in order. Returns { model, response } (response.ok) or null when every
// model failed, the key is absent, or Google is geo-blocked. Never throws.
export async function googleChat(env, { system, user, maxTokens = 1500, stream = false, tier = 'smart', signal, fetch: fetchFn = fetch } = {}) {
  if (!hasGoogle(env) || Date.now() < geoBlockedUntil) return null;
  let models;
  try { models = await loadModels(env, tier, fetchFn); } catch { return null; }
  for (const model of models) {
    if ((cooldown.get(model) || 0) > Date.now()) continue;
    let res;
    try {
      const timeout = AbortSignal.timeout(stream ? 120000 : TIMEOUT_MS);
      res = await fetchFn(`${BASE}/openai/chat/completions`, {
        method: 'POST',
        signal: signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${googleKey(env)}` },
        body: JSON.stringify({ model, messages: buildMessages(model, system, user), max_tokens: maxTokens, stream }),
      });
    } catch {
      cooldown.set(model, Date.now() + COOLDOWN_MS);
      continue;
    }
    if (res.ok) return { model, response: res };
    let text = '';
    try { text = await res.text(); } catch { /* ignore */ }
    if (res.status === 400 && /location is not supported/i.test(text)) {
      geoBlockedUntil = Date.now() + GEO_COOLDOWN_MS;
      return null;
    }
    cooldown.set(model, Date.now() + (res.status === 429 ? retryAfterMs(res) : COOLDOWN_MS));
  }
  return null;
}

// Non-streaming text. Returns { model, text, usage } or null to signal "fall through".
export async function googleText(env, opts) {
  const hit = await googleChat(env, { ...opts, stream: false });
  if (!hit) return null;
  try {
    const data = await hit.response.json();
    const text = String(data?.choices?.[0]?.message?.content ?? '').trim();
    if (!text) { cooldown.set(hit.model, Date.now() + COOLDOWN_MS); return null; }
    return { model: hit.model, text, usage: data.usage || null };
  } catch {
    return null;
  }
}

// A CONJURE `Complete` that tries Google first, then `fallback` (e.g. workersAiComplete).
export function googleComplete(env, fallback) {
  return async (system, user, opts = {}) => {
    const out = await googleText(env, { system, user, maxTokens: opts.maxTokens ?? 2000, tier: 'smart' });
    if (out) return out.text;
    if (fallback) return fallback(system, user, opts);
    throw new Error('The model returned no text.');
  };
}
