import { checkRateLimit } from './_rate-limit.js';
import {
  getRedisCredentials,
  readJsonBatchFromUpstashWithStatus,
  redisPipeline,
} from './_upstash-json.js';

export const config = { runtime: 'edge' };

// Mirrors ENDPOINT_RATE_POLICIES['/api/translate'] in server/_shared/rate-limit.ts
// (api/*.js cannot import ../server/). tests/rate-limit.test.mts pins the pair.
const RATE_LIMIT_SCOPE = 'translate';
const RATE_LIMIT_PER_MINUTE = 60;
const RATE_LIMIT_WINDOW = '60 s';

const MAX_BATCH_TEXTS = 30;
const MAX_TEXT_LENGTH = 4000;
const MAX_BATCH_CHARS = 12000;
const CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;
const CACHE_KEY_PREFIX = 'translate:v2:';

const PROVIDER_TIMEOUT_MS = 4000;
const LLM_TIMEOUT_MS = 10000;
const TOTAL_TRANSLATION_BUDGET_MS = 19000;
const FETCH_CONCURRENCY = 6;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function getRequestHost(req) {
  const forwarded = req.headers.get('x-forwarded-host');
  const raw = forwarded || req.headers.get('host') || '';
  const first = raw.split(',')[0]?.trim().toLowerCase();
  if (first) return first;
  try {
    return new URL(req.url).host.toLowerCase();
  } catch {
    return '';
  }
}

const LOOPBACK_ORIGIN_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isSameOrigin(req) {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    // Docker/self-hosted nginx terminates /api/ and forwards Origin as
    // http://localhost so the local sidecar's browser-origin checks pass.
    const originHostname = new URL(origin).hostname.toLowerCase();
    if (LOOPBACK_ORIGIN_HOSTS.has(originHost) || LOOPBACK_ORIGIN_HOSTS.has(originHostname)) return true;
    return originHost === getRequestHost(req);
  } catch {
    return false;
  }
}

function baseHeaders(req) {
  const origin = req.headers.get('origin');
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  };
  if (origin && isSameOrigin(req)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
  }
  return headers;
}

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers });
}

function normalizeTargetLang(value) {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (!lower || lower === 'zh' || lower === 'zh-cn' || lower === 'zh-hans' || lower === 'zh-sg') return 'zh-CN';
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo' || lower === 'zh-hant') return 'zh-TW';
  return null;
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function normalizeChatCompletionsUrl(raw) {
  try {
    const url = new URL(raw);
    const path = url.pathname.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(path)) return raw;
    if (/\/v1$/i.test(path)) {
      url.pathname = `${path}/chat/completions`;
      return url.toString();
    }
    url.pathname = `${path || ''}/v1/chat/completions`;
    return url.toString();
  } catch {
    return raw;
  }
}

function getLlmConfigs() {
  const configs = [];
  const nvidiaKey = process.env.NVIDIA_API_KEY;
  if (nvidiaKey) {
    const configuredModel = (process.env.NVIDIA_TRANSLATE_MODEL || '').trim();
    configs.push({
      kind: 'nvidia',
      apiUrl: 'https://integrate.api.nvidia.com/v1/chat/completions',
      apiKey: nvidiaKey,
      rivaModel: configuredModel || process.env.NVIDIA_RIVA_MODEL || 'nvidia/riva-translate-4b-instruct-v2',
      llmModel: configuredModel && !configuredModel.includes('riva')
        ? configuredModel
        : (process.env.NVIDIA_LLM_MODEL || 'qwen/qwen4-35b-a3b'),
      extraHeaders: {},
    });
  }
  const genericUrl = process.env.LLM_API_URL;
  const genericModel = process.env.TRANSLATE_MODEL || process.env.LLM_MODEL;
  if (genericUrl && genericModel) {
    configs.push({
      kind: 'generic',
      apiUrl: normalizeChatCompletionsUrl(genericUrl),
      model: genericModel,
      apiKey: process.env.LLM_API_KEY || '',
      extraHeaders: {},
    });
  }
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  if (openRouterKey) {
    configs.push({
      kind: 'openrouter',
      apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
      model: process.env.TRANSLATE_MODEL || process.env.OPENROUTER_TRANSLATE_MODEL || 'deepseek/deepseek-v4-flash',
      apiKey: openRouterKey,
      extraHeaders: {
        'HTTP-Referer': 'https://worldmonitor.app',
        'X-Title': 'World Monitor',
      },
    });
  }
  return configs;
}

function extractJsonArray(content) {
  if (typeof content !== 'string') return null;
  const trimmed = content.trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const arrayStart = trimmed.indexOf('[');
  const arrayEnd = trimmed.lastIndexOf(']');
  if (arrayStart !== -1 && arrayEnd > arrayStart) candidates.push(trimmed.slice(arrayStart, arrayEnd + 1));
  const objStart = trimmed.indexOf('{');
  const objEnd = trimmed.lastIndexOf('}');
  if (objStart !== -1 && objEnd > objStart) candidates.push(trimmed.slice(objStart, objEnd + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.translations)) return parsed.translations;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function isRivaEligible(texts, targetLang) {
  if (targetLang !== 'zh-CN' && targetLang !== 'zh-TW') return false;
  const totalChars = texts.reduce((sum, text) => sum + text.length, 0);
  if (totalChars > 2400) return false;
  return texts.every((text) => /^[\x09\x0A\x0D\x20-\x7E]*$/.test(text) && /[A-Za-z]/.test(text) && guessSourceLanguage(text) === 'en');
}

async function callNvidiaChat(config, model, messages, maxTokens) {
  try {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
      ...config.extraHeaders,
    };
    const resp = await fetch(config.apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: maxTokens,
        messages,
      }),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return typeof data?.choices?.[0]?.message?.content === 'string'
      ? data.choices[0].message.content
      : null;
  } catch {
    return null;
  }
}

async function translateWithNvidia(config, texts, targetLang) {
  const totalChars = texts.reduce((sum, text) => sum + text.length, 0);
  const languageName = targetLang === 'zh-TW' ? 'Traditional Chinese (Taiwan)' : 'Simplified Chinese (Mainland China)';
  const genericSystem = `You are a translation engine. Translate every string in the JSON array into ${languageName}. `
    + 'Preserve numbers, URLs, email addresses, ticker symbols, code, HTML tags, Markdown markup and emoji. '
    + 'Return ONLY a JSON array of strings with exactly the same length and order as the input array. Do not explain.';

  const attempts = [];
  if (isRivaEligible(texts, targetLang)) {
    attempts.push({ model: config.rivaModel, riva: true });
  }
  if (!attempts.some((attempt) => attempt.model === config.llmModel)) {
    attempts.push({ model: config.llmModel, riva: false });
  }

  for (const attempt of attempts) {
    const messages = attempt.riva
      ? [
        { role: 'system', content: targetLang === 'zh-TW' ? 'en-zh-tw' : 'en-zh-cn' },
        { role: 'user', content: JSON.stringify(texts) },
      ]
      : [
        { role: 'system', content: genericSystem },
        { role: 'user', content: JSON.stringify(texts) },
      ];
    const maxTokens = attempt.riva
      ? Math.min(2048, Math.max(256, totalChars * 2 + 128))
      : Math.min(8192, Math.max(512, totalChars * 3 + 256));
    const content = await callNvidiaChat(config, attempt.model, messages, maxTokens);
    const parsed = extractJsonArray(content);
    if (Array.isArray(parsed) && parsed.length === texts.length) {
      const mapped = parsed.map((item) => (typeof item === 'string' && item.trim() ? item.trim() : null));
      if (mapped.some(Boolean)) return mapped;
    }
  }
  return null;
}

async function translateWithLlm(config, texts, targetLang) {
  const languageName = targetLang === 'zh-TW' ? 'Traditional Chinese (Taiwan)' : 'Simplified Chinese (Mainland China)';
  const systemPrompt = `You are a translation engine. Translate every string in the JSON array into ${languageName}. `
    + 'Preserve numbers, URLs, email addresses, ticker symbols, code, HTML tags, Markdown markup and emoji. '
    + 'Return ONLY a JSON array of strings with exactly the same length and order as the input array. Do not explain.';
  const headers = {
    'Content-Type': 'application/json',
    ...config.extraHeaders,
  };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  const body = {
    model: config.model,
    temperature: 0,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: JSON.stringify(texts) },
    ],
  };
  if (config.kind === 'openrouter') body.reasoning = { enabled: false };
  try {
    const resp = await fetch(config.apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content;
    const parsed = extractJsonArray(content);
    if (!Array.isArray(parsed) || parsed.length !== texts.length) return null;
    return parsed.map((item) => (typeof item === 'string' && item.trim() ? item.trim() : null));
  } catch {
    return null;
  }
}

function googleTarget(targetLang) {
  return targetLang === 'zh-TW' ? 'zh-TW' : 'zh-CN';
}

async function translateWithGoogleA(text, targetLang) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(googleTarget(targetLang))}&dt=t&q=${encodeURIComponent(text)}`;
  const resp = await fetch(url, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`googleA HTTP ${resp.status}`);
  const data = await resp.json();
  const segments = Array.isArray(data) && Array.isArray(data[0]) ? data[0] : [];
  const translated = segments.map((segment) => (Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : '')).join('');
  if (!translated.trim()) throw new Error('googleA empty');
  return translated;
}

async function translateWithGoogleB(text, targetLang) {
  const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(googleTarget(targetLang))}&q=${encodeURIComponent(text)}`;
  const resp = await fetch(url, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`googleB HTTP ${resp.status}`);
  const data = await resp.json();
  let translated = '';
  if (Array.isArray(data)) {
    if (Array.isArray(data[0])) {
      translated = data.map((row) => (Array.isArray(row) ? row[0] : row)).filter((v) => typeof v === 'string').join('');
    } else if (typeof data[0] === 'string') {
      translated = data[0];
    }
  }
  if (!translated.trim()) throw new Error('googleB empty');
  return translated;
}

function splitForMyMemory(text, maxLength) {
  if (text.length <= maxLength) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    let cut = remaining.lastIndexOf(' ', maxLength);
    if (cut < Math.floor(maxLength * 0.5)) cut = maxLength;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).replace(/^\s+/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function guessSourceLanguage(text) {
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\uac00-\ud7af]/.test(text)) return 'ko';
  if (/[\u0400-\u04ff]/.test(text)) return 'ru';
  if (/[\u0600-\u06ff]/.test(text)) return 'ar';
  if (/[\u0e00-\u0e7f]/.test(text)) return 'th';
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh-CN';
  return 'en';
}

// MyMemory does not accept "auto" as a source language; pick a best-effort
// source code from the text's script so the fallback actually returns data.
async function translateWithMyMemory(text, targetLang) {
  const sourceTarget = googleTarget(targetLang);
  const sourceLang = guessSourceLanguage(text);
  if (sourceLang.toLowerCase() === sourceTarget.toLowerCase()) return text;
  const pair = `${sourceLang}|${sourceTarget}`;
  const chunks = splitForMyMemory(text, 450);
  const out = [];
  for (const chunk of chunks) {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=${encodeURIComponent(pair)}`;
    const resp = await fetch(url, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!resp.ok) throw new Error(`mymemory HTTP ${resp.status}`);
    const data = await resp.json();
    if (data?.responseStatus !== 200 && data?.responseStatus !== '200') throw new Error('mymemory status');
    const translated = typeof data?.responseData?.translatedText === 'string' ? data.responseData.translatedText : '';
    if (!translated.trim()) throw new Error('mymemory empty');
    out.push(translated);
  }
  return out.join('');
}

async function translateWithGoogleWeb(text, targetLang) {
  const url = `https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(googleTarget(targetLang))}&dt=t&q=${encodeURIComponent(text)}`;
  const resp = await fetch(url, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`googleWeb HTTP ${resp.status}`);
  const data = await resp.json();
  const segments = Array.isArray(data) && Array.isArray(data[0]) ? data[0] : [];
  const translated = segments.map((segment) => (Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : '')).join('');
  if (!translated.trim()) throw new Error('googleWeb empty');
  return translated;
}

const FREE_PROVIDERS = [
  { name: 'google', fn: translateWithGoogleA },
  { name: 'mymemory', fn: translateWithMyMemory },
  { name: 'google-client', fn: translateWithGoogleB },
  { name: 'google-web', fn: translateWithGoogleWeb },
];

async function translateMissingWithFreeProviders(texts, missingIndices, results, deadline) {
  const pending = new Set(missingIndices);
  for (const provider of FREE_PROVIDERS) {
    if (pending.size === 0 || Date.now() >= deadline) break;
    const indices = Array.from(pending);
    let successes = 0;
    let consecutiveErrors = 0;
    let providerDead = false;
    for (let start = 0; start < indices.length && !providerDead && Date.now() < deadline; start += FETCH_CONCURRENCY) {
      const slice = indices.slice(start, start + FETCH_CONCURRENCY);
      const settled = await Promise.all(slice.map(async (index) => {
        try {
          const translated = await provider.fn(texts[index]);
          return { index, translated: typeof translated === 'string' && translated.trim() ? translated : null };
        } catch {
          return { index, translated: null };
        }
      }));
      for (const item of settled) {
        if (item.translated !== null) {
          results[item.index] = item.translated;
          pending.delete(item.index);
          successes += 1;
          consecutiveErrors = 0;
        } else {
          consecutiveErrors += 1;
        }
      }
      if (successes === 0 && consecutiveErrors >= FETCH_CONCURRENCY) providerDead = true;
    }
  }
}

async function readCachedTranslations(keys) {
  const cached = new Map();
  if (!getRedisCredentials() || keys.length === 0) return cached;
  try {
    const rows = await readJsonBatchFromUpstashWithStatus(keys, 2000);
    rows.forEach((row, index) => {
      if (row?.status === 'hit' && typeof row.value === 'string') {
        cached.set(keys[index], row.value);
      }
    });
  } catch {
    // Cache is best-effort.
  }
  return cached;
}

function cacheWrittenTranslations(entries, ctx) {
  if (!getRedisCredentials() || entries.length === 0) return;
  const commands = entries.map(([key, value]) => [
    'SET', key, JSON.stringify(value), 'EX', String(CACHE_TTL_SECONDS),
  ]);
  const task = redisPipeline(commands, 5000).catch(() => null);
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
}

export default async function handler(req, ctx) {
  if (!isSameOrigin(req)) {
    return jsonResponse({ error: 'Forbidden' }, 403, { 'Content-Type': 'application/json' });
  }

  const headers = baseHeaders(req);
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, { ...headers, Allow: 'POST, OPTIONS' });
  }

  const limited = await checkRateLimit(req, headers, {
    ctx,
    scope: RATE_LIMIT_SCOPE,
    limit: RATE_LIMIT_PER_MINUTE,
    window: RATE_LIMIT_WINDOW,
  });
  if (limited) return limited;

  let payload;
  try {
    const raw = await req.text();
    if (raw.length > MAX_BATCH_CHARS * 8) {
      return jsonResponse({ error: 'Request body too large' }, 413, headers);
    }
    payload = JSON.parse(raw);
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400, headers);
  }

  const targetLang = normalizeTargetLang(payload?.targetLang);
  if (!targetLang) {
    return jsonResponse({ error: 'Unsupported target language' }, 400, headers);
  }

  const inputTexts = payload?.texts;
  if (!Array.isArray(inputTexts) || inputTexts.length === 0 || inputTexts.length > MAX_BATCH_TEXTS) {
    return jsonResponse({ error: `texts must be an array of 1 to ${MAX_BATCH_TEXTS} strings` }, 400, headers);
  }
  let totalChars = 0;
  const texts = [];
  for (const item of inputTexts) {
    if (typeof item !== 'string') return jsonResponse({ error: 'texts must contain strings' }, 400, headers);
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_TEXT_LENGTH) {
      return jsonResponse({ error: `Each text must be 1 to ${MAX_TEXT_LENGTH} characters` }, 400, headers);
    }
    totalChars += trimmed.length;
    if (totalChars > MAX_BATCH_CHARS) {
      return jsonResponse({ error: `Total text length exceeds ${MAX_BATCH_CHARS} characters` }, 400, headers);
    }
    texts.push(trimmed);
  }

  try {
    const deadline = Date.now() + TOTAL_TRANSLATION_BUDGET_MS;
    const results = new Array(texts.length).fill(null);
    const hashes = await Promise.all(texts.map((text) => sha256Hex(text)));
    const cacheKeys = hashes.map((hash) => `${CACHE_KEY_PREFIX}${targetLang}:${hash}`);
    const cached = await readCachedTranslations(cacheKeys);
    const missingIndices = [];
    for (let i = 0; i < texts.length; i++) {
      const hit = cached.get(cacheKeys[i]);
      if (typeof hit === 'string' && hit) results[i] = hit;
      else missingIndices.push(i);
    }

    if (missingIndices.length > 0) {
      let remaining = missingIndices.slice();
      for (const llm of getLlmConfigs()) {
        if (remaining.length === 0 || Date.now() >= deadline) break;
        const subset = remaining.map((i) => texts[i]);
        const llmResults = llm.kind === 'nvidia'
          ? await translateWithNvidia(llm, subset, targetLang)
          : await translateWithLlm(llm, subset, targetLang);
        if (Array.isArray(llmResults)) {
          llmResults.forEach((translated, position) => {
            if (typeof translated === 'string' && translated) {
              results[remaining[position]] = translated;
            }
          });
        }
        remaining = remaining.filter((i) => !results[i]);
      }
      if (remaining.length > 0) {
        await translateMissingWithFreeProviders(texts, remaining, results, deadline);
      }
    }

    const newCacheEntries = [];
    for (let i = 0; i < texts.length; i++) {
      if (!results[i]) results[i] = texts[i];
      if (results[i] !== texts[i] && !cached.has(cacheKeys[i])) {
        newCacheEntries.push([cacheKeys[i], results[i]]);
      }
    }
    cacheWrittenTranslations(newCacheEntries, ctx);

    return jsonResponse({ translations: results, targetLang }, 200, headers);
  } catch {
    return jsonResponse({ error: 'Translation failed' }, 502, headers);
  }
}
