// Pluggable LLM provider registry: add ANY model host by configuration alone.
// AI_PROVIDERS_JSON (JSON array) and/or AI_PROVIDERS_FILE (path to a JSON file) list entries:
//   {"name":"mistral","kind":"openai","baseUrl":"https://api.mistral.ai/v1","apiKeyEnv":"MISTRAL_API_KEY",
//    "smart":["mistral-large-latest"],"fast":["mistral-small-latest"],"priority":20,"headers":{},"enabled":true}
// kind: "openai" (any OpenAI-compatible server), "anthropic" (Messages API), "gemini" (Google).
// Keys are only ever read from the env var named in apiKeyEnv; entries that embed a key are rejected.

export const BUILTIN_PRIORITY = { google: 10, anthropic: 100, 'workers-ai': 200 };
export const KINDS = ['openai', 'anthropic', 'gemini'];
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRET_LIKE = /(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{16,}|xai-[A-Za-z0-9]{16,}|Bearer\s+\S{12,})/;
const SECRET_FIELDS = /^(apikey|api_key|key|token|secret|password|authorization)$/i;
const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]|host\.docker\.internal)/i;

// Returns { entry } or { error } (error text never contains the offending value).
export function validateEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'entry is not an object' };
  for (const k of Object.keys(raw)) if (SECRET_FIELDS.test(k)) return { error: `field "${k}" is not allowed: set the key in an env var and name it with apiKeyEnv` };
  if (SECRET_LIKE.test(JSON.stringify(raw))) return { error: 'entry appears to contain a literal key: use apiKeyEnv' };
  const name = String(raw.name ?? '').toLowerCase();
  if (!NAME.test(name) || name in BUILTIN_PRIORITY) return { error: 'name must be 1-32 chars [a-z0-9_-] and not a built-in provider' };
  if (!KINDS.includes(raw.kind)) return { error: `kind must be one of ${KINDS.join(', ')}` };
  let baseUrl = raw.baseUrl ? String(raw.baseUrl).replace(/\/+$/, '') : '';
  if (!baseUrl) {
    baseUrl = { anthropic: 'https://api.anthropic.com', gemini: 'https://generativelanguage.googleapis.com/v1beta/openai' }[raw.kind] || '';
    if (!baseUrl) return { error: 'baseUrl is required for kind "openai"' };
  }
  let url;
  try { url = new URL(baseUrl); } catch { return { error: 'baseUrl is not a valid URL' }; }
  if (url.username || url.password) return { error: 'baseUrl must not embed credentials' };
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && PRIVATE_HOST.test(url.hostname))) return { error: 'baseUrl must be https (http only for local/private hosts)' };
  const apiKeyEnv = raw.apiKeyEnv == null || raw.apiKeyEnv === '' ? '' : String(raw.apiKeyEnv);
  if (apiKeyEnv && !ENV_NAME.test(apiKeyEnv)) return { error: 'apiKeyEnv must be an environment variable NAME (UPPER_SNAKE_CASE), not a key' };
  const tier = (v) => (v == null || v === 'auto' ? 'auto' : Array.isArray(v) && v.every((m) => typeof m === 'string' && m) ? v.map(String) : null);
  const smart = tier(raw.smart);
  const fast = tier(raw.fast);
  if (!smart || !fast) return { error: 'smart/fast must be "auto" or a list of model ids' };
  const headers = {};
  for (const [h, v] of Object.entries(raw.headers && typeof raw.headers === 'object' ? raw.headers : {})) {
    if (/^(authorization|x-api-key|api-key)$/i.test(h)) return { error: 'set keys with apiKeyEnv, not headers' };
    headers[h] = String(v);
  }
  const priority = Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 50;
  return { entry: { name, kind: raw.kind, baseUrl, apiKeyEnv, smart, fast: raw.fast == null ? smart : fast, priority, headers, enabled: raw.enabled !== false } };
}

const warned = new Set();
const defaultWarn = (m) => { if (!warned.has(m)) { warned.add(m); console.warn(`[ai-providers] ${m}`); } };

// Parse a JSON array string into valid entries; each bad entry is skipped with one warning.
export function parseProviders(raw, warn = defaultWarn) {
  if (!raw || !String(raw).trim()) return [];
  let list;
  try { list = JSON.parse(raw); } catch { warn('config is not valid JSON, ignored'); return []; }
  if (!Array.isArray(list)) { warn('config must be a JSON array, ignored'); return []; }
  const seen = new Set();
  const out = [];
  list.forEach((item, i) => {
    const { entry, error } = validateEntry(item);
    const label = `entry ${i}${typeof item?.name === 'string' && NAME.test(item.name) ? ` (${item.name})` : ''}`;
    if (error) return warn(`${label} skipped: ${error}`);
    if (seen.has(entry.name)) return warn(`${label} skipped: duplicate name`);
    seen.add(entry.name);
    if (entry.enabled) out.push(entry);
  });
  return out;
}

// Reads AI_PROVIDERS_JSON and AI_PROVIDERS_FILE (env binding first, then process.env).
export async function loadProviders(env = {}, { warn = defaultWarn, readFile } = {}) {
  const get = (k) => env?.[k] || process.env[k] || '';
  const entries = parseProviders(get('AI_PROVIDERS_JSON'), warn);
  const file = get('AI_PROVIDERS_FILE');
  if (file) {
    try {
      const read = readFile || (await import('node:fs')).readFileSync;
      entries.push(...parseProviders(String(read(file, 'utf8')), warn).filter((e) => !entries.some((x) => x.name === e.name)));
    } catch { warn('AI_PROVIDERS_FILE could not be read, ignored'); }
  }
  return entries;
}

// Order of provider names to try. AI_PROVIDER_ORDER wins; otherwise sort by priority
// (Google 10, custom default 50, Anthropic 100, Workers AI 200; ties keep config order).
export function orderProviders(env, custom = []) {
  const set = String((env?.AI_PROVIDER_ORDER ?? process.env.AI_PROVIDER_ORDER) || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (set.length) return set;
  const all = [...Object.entries(BUILTIN_PRIORITY).map(([name, p]) => ({ name, p })), ...custom.map((e) => ({ name: e.name, p: e.priority }))];
  return all.map((x, i) => ({ ...x, i })).sort((a, b) => a.p - b.p || a.i - b.i).map((x) => x.name);
}
