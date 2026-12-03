// Interface language for large static sites: detected from the browser, remembered
// when chosen from the (ENG) (RU) tabs at the top of the page, English fallback. Only
// the chosen language's catalog is fetched (same origin, committed JSON, no model
// calls), so pages stay light.
// Catalogs are generated with infinitum-nexus packages/i18n (extract.ts + translate.ts).
// i18n.js is vendored unchanged from that package; i18n.css adds the .lang-tabs rules.
import { startI18n, detectLocale, DEFAULT_STORAGE_KEY } from './i18n.js';
import languages from './languages.js';

const base = new URL('.', import.meta.url);
const supported = ['en', ...languages];
const lang = detectLocale({ supported, fallback: 'en', storageKey: DEFAULT_STORAGE_KEY });
const catalogs = Object.fromEntries(supported.map((c) => [c, {}]));
if (lang !== 'en') {
  try {
    catalogs[lang] = await (await fetch(new URL(`locales/${lang}.json`, base))).json();
  } catch {
    // Offline or blocked: stay in English.
  }
}

export const i18n = startI18n({ catalogs, supported });
export const t = i18n.t;
// Another language needs its catalog: reload, and the choice (already stored) applies.
i18n.subscribe(() => { if (i18n.locale !== lang) location.reload(); });

// (ENG) (RU) tabs in a slim bar at the very top of every page.
const TAB_LABELS = { en: 'ENG', ru: 'RU' };
const mountTabs = () => {
  if (supported.length < 2 || document.querySelector('.lang-tabs')) return;
  const bar = document.createElement('nav');
  bar.className = 'lang-tabs';
  bar.setAttribute('aria-label', 'Language / Язык');
  bar.setAttribute('translate', 'no');
  for (const code of supported) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.lang = code;
    tab.textContent = `(${TAB_LABELS[code] ?? code.toUpperCase()})`;
    tab.setAttribute('aria-pressed', String(code === lang));
    tab.addEventListener('click', () => { if (code !== i18n.locale) i18n.setLocale(code); });
    bar.append(tab);
  }
  const skip = document.querySelector('body > .skip-link');
  if (skip) skip.after(bar); else document.body.prepend(bar);
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountTabs, { once: true });
else mountTabs();
