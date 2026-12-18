/*
 * Runtime Chinese auto-translation layer.
 *
 * Loaded by the dashboard, variant/plugin pages, /pro, /blog and /docs.
 * It walks text nodes and a few user-visible attributes, batches English
 * strings to POST /api/translate, caches results in localStorage, and keeps
 * watching for new DOM content (news refresh, panel switches, SPA routes).
 *
 * It only mutates existing text nodes' nodeValue and attribute values. It
 * never replaces nodes or innerHTML, so event listeners and framework
 * reconciliation (React etc.) keep their node identities.
 */
(function () {
  'use strict';

  if (window.__wmAutoTranslateInstalled) return;
  window.__wmAutoTranslateInstalled = true;

  var EXPLICIT_LOCALE_KEY = 'wm-locale-explicit';
  var CACHE_STORAGE_PREFIX = 'wm-auto-translate:v1:';
  var ENDPOINT = '/api/translate';
  var MAX_BATCH_TEXTS = 24;
  var MAX_BATCH_CHARS = 9000;
  var MAX_TEXT_LENGTH = 4000;
  var MAX_CACHE_ENTRIES = 4000;

  function detectTargetLanguage() {
    var html = document.documentElement;
    if (!html) return null;
    if (html.getAttribute('data-wm-auto-translate') === 'off') return null;
    if (html.getAttribute('translate') === 'no') return null;

    var queryLang = '';
    try {
      queryLang = new URLSearchParams(window.location.search).get('lang') || '';
    } catch (e) { /* ignore */ }

    var explicit = '';
    try {
      explicit = localStorage.getItem(EXPLICIT_LOCALE_KEY) || '';
    } catch (e) { /* private mode */ }

    var chosen = queryLang || explicit;
    if (chosen) {
      var lower = chosen.toLowerCase();
      // An explicit non-Chinese choice (via Settings or ?lang=) turns the
      // runtime translation layer off so that language selection still works.
      if (lower.indexOf('zh') !== 0) return null;
      if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant' || lower.indexOf('zh-hant') === 0) return 'zh-TW';
      return 'zh-CN';
    }

    var docLang = (html.getAttribute('lang') || '').toLowerCase();
    if (docLang === 'zh-tw' || docLang === 'zh-hk' || docLang === 'zh-hant' || docLang.indexOf('zh-hant') === 0) {
      return 'zh-TW';
    }

    // Default: Simplified Chinese for every visitor and every page.
    return 'zh-CN';
  }

  var targetLang = detectTargetLanguage();
  if (!targetLang) return;

  try {
    if (!document.documentElement.getAttribute('lang') || !/^zh/i.test(document.documentElement.getAttribute('lang') || '')) {
      document.documentElement.setAttribute('lang', targetLang === 'zh-TW' ? 'zh-TW' : 'zh-CN');
    }
  } catch (e) { /* ignore */ }

  var cacheStorageKey = CACHE_STORAGE_PREFIX + targetLang;
  var cache = Object.create(null);
  try {
    var rawCache = localStorage.getItem(cacheStorageKey);
    if (rawCache) {
      var parsedCache = JSON.parse(rawCache);
      if (parsedCache && typeof parsedCache === 'object' && !Array.isArray(parsedCache)) {
        Object.keys(parsedCache).forEach(function (key) {
          if (typeof parsedCache[key] === 'string') cache[key] = parsedCache[key];
        });
      }
    }
  } catch (e) { /* ignore corrupted cache */ }

  var saveTimer = null;
  function scheduleCacheSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(function () {
      saveTimer = null;
      try {
        var keys = Object.keys(cache);
        if (keys.length > MAX_CACHE_ENTRIES) {
          for (var i = 0; i < keys.length - MAX_CACHE_ENTRIES; i++) delete cache[keys[i]];
        }
        localStorage.setItem(cacheStorageKey, JSON.stringify(cache));
      } catch (e) { /* quota or private mode */ }
    }, 800);
  }

  function cacheKey(text) {
    return targetLang + '\u0001' + text;
  }
  function getCached(text) {
    var key = cacheKey(text);
    return Object.prototype.hasOwnProperty.call(cache, key) ? cache[key] : null;
  }
  function setCached(text, translated) {
    cache[cacheKey(text)] = translated;
    scheduleCacheSave();
  }

  // Records keyed by original core text.
  var targetsByCore = Object.create(null);
  var queuedCores = [];
  var queuedSet = Object.create(null);
  var inFlight = false;
  var consecutiveFailures = 0;
  var disabled = false;

  function addTarget(core, record) {
    var list = targetsByCore[core];
    if (!list) {
      targetsByCore[core] = list = [];
    }
    list.push(record);
    if (getCached(core) !== null) {
      applyTranslation(core, getCached(core));
      return;
    }
    if (!queuedSet[core] && !disabled) {
      queuedSet[core] = true;
      queuedCores.push(core);
      scheduleFlush();
    }
  }

  function applyCoreText(value, translated, leading, trailing) {
    if (translated === null || translated === undefined || translated === '') return value;
    var result = leading + translated + trailing;
    return result;
  }

  function applyTranslation(core, translated) {
    var list = targetsByCore[core];
    if (!list) return;
    for (var i = 0; i < list.length; i++) {
      var record = list[i];
      if (record.kind === 'text') {
        var node = record.node;
        if (!node || !node.isConnected) continue;
        if (node.nodeValue !== record.value) continue;
        if (translated && translated !== core) {
          disconnectObserver();
          try {
            node.nodeValue = applyCoreText(core, translated, record.leading, record.trailing);
          } finally {
            reconnectObserver();
          }
        }
      } else if (record.kind === 'attr') {
        var el = record.el;
        if (!el || !el.isConnected) continue;
        if (el.getAttribute(record.name) !== record.value) continue;
        if (translated && translated !== core) {
          disconnectObserver();
          try {
            el.setAttribute(record.name, applyCoreText(core, translated, record.leading, record.trailing));
          } finally {
            reconnectObserver();
          }
        }
      }
    }
    delete targetsByCore[core];
  }

  // ---- Eligibility -------------------------------------------------------

  var CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
  var LETTER_RE = /[A-Za-z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u0590-\u06ff]/;
  var URL_RE = /^(?:https?:\/\/|www\.)\S+$/i;
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  var DOMAIN_RE = /^[\w.-]+\.(?:com|org|net|io|app|dev|ai|cn|co|gov|edu)(?:\/\S*)?$/i;
  var TICKER_RE = /^\$?[A-Z0-9]{1,5}(?:\.[A-Z]{1,2})?$/;
  var COMMON_SHORT_WORDS = {
    LIVE: 1, NEW: 1, HOT: 1, RISK: 1, FREE: 1, ALERT: 1, WAR: 1, HIGH: 1, LOW: 1,
    ON: 1, OFF: 1, TOP: 1, ALL: 1, MAP: 1, PRO: 0
  };

  var SKIP_TEXT_CLOSEST = [
    'script', 'style', 'noscript', 'template', 'code', 'pre', 'kbd', 'samp', 'var',
    'textarea', 'select', 'option', 'svg', 'canvas', 'math',
    '[translate="no"]', '.notranslate', '[data-no-translate]', '[data-wm-no-translate]',
    '[contenteditable="true"]', '.ticker', '.symbol', '[data-ticker]', '[data-symbol]'
  ].join(',');

  var SKIP_ATTR_CLOSEST = [
    'script', 'style', 'noscript', 'template', 'code', 'pre', 'kbd', 'samp', 'var',
    'svg', 'canvas', 'math', '[translate="no"]', '.notranslate', '[data-no-translate]',
    '[data-wm-no-translate]', '[contenteditable="true"]', '.ticker', '.symbol',
    '[data-ticker]', '[data-symbol]'
  ].join(',');

  function shouldTranslateCore(core) {
    if (!core || core.length < 2 || core.length > MAX_TEXT_LENGTH) return false;
    if (CJK_RE.test(core)) return false;
    if (!LETTER_RE.test(core)) return false;
    if (URL_RE.test(core) || EMAIL_RE.test(core) || DOMAIN_RE.test(core)) return false;
    if (TICKER_RE.test(core) && !COMMON_SHORT_WORDS[core]) return false;
    return true;
  }

  function splitOuterWhitespace(value) {
    var leading = (value.match(/^\s*/) || [''])[0];
    var trailing = (value.match(/\s*$/) || [''])[0];
    var core = value.slice(leading.length, value.length - trailing.length);
    return { leading: leading, trailing: trailing, core: core };
  }

  function scanTextNode(node) {
    if (!node || node.nodeType !== 3) return;
    var value = node.nodeValue;
    if (!value || !LETTER_RE.test(value)) return;
    var parent = node.parentElement;
    if (!parent) return;
    if (parent.closest && parent.closest(SKIP_TEXT_CLOSEST)) return;
    var parts = splitOuterWhitespace(value);
    if (!shouldTranslateCore(parts.core)) return;
    if (getCached(parts.core) === parts.core) return;
    addTarget(parts.core, {
      kind: 'text', node: node, value: value,
      leading: parts.leading, trailing: parts.trailing
    });
  }

  function scanAttribute(el, name) {
    if (!el || !el.getAttribute) return;
    if (el.closest && el.closest(SKIP_ATTR_CLOSEST)) return;
    if (el.tagName === 'INPUT') {
      var type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'password' || type === 'hidden') return;
    }
    var value = el.getAttribute(name);
    if (!value || !LETTER_RE.test(value)) return;
    var parts = splitOuterWhitespace(value);
    if (!shouldTranslateCore(parts.core)) return;
    if (getCached(parts.core) === parts.core) return;
    addTarget(parts.core, {
      kind: 'attr', el: el, name: name, value: value,
      leading: parts.leading, trailing: parts.trailing
    });
  }

  function scanElementAttributes(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.hasAttribute && root.hasAttribute('title')) scanAttribute(root, 'title');
    if (root.hasAttribute && root.hasAttribute('placeholder')) scanAttribute(root, 'placeholder');
    if (root.hasAttribute && root.hasAttribute('aria-label')) scanAttribute(root, 'aria-label');
    if (!root.querySelectorAll) return;
    var nodes = root.querySelectorAll('[title],[placeholder],[aria-label]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.hasAttribute('title')) scanAttribute(el, 'title');
      if (el.hasAttribute('placeholder')) scanAttribute(el, 'placeholder');
      if (el.hasAttribute('aria-label')) scanAttribute(el, 'aria-label');
    }
  }

  function scanNode(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      scanTextNode(root);
      return;
    }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) {
      if (root.matches && root.matches(SKIP_TEXT_CLOSEST)) {
        // still attributes may be on non-translatable containers? skip entirely for script/style
        if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(root.tagName)) return;
      }
      scanElementAttributes(root);
    }
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var node;
    while ((node = walker.nextNode())) {
      scanTextNode(node);
    }
  }

  // ---- Batching + network ------------------------------------------------

  function scheduleFlush() {
    if (flushTimer || inFlight || disabled) return;
    flushTimer = setTimeout(function () {
      flushTimer = null;
      flushBatch();
    }, 120);
  }
  var flushTimer = null;

  function takeBatch() {
    var batch = [];
    var totalChars = 0;
    while (queuedCores.length > 0 && batch.length < MAX_BATCH_TEXTS) {
      var core = queuedCores[0];
      if (batch.length > 0 && totalChars + core.length > MAX_BATCH_CHARS) break;
      queuedCores.shift();
      delete queuedSet[core];
      batch.push(core);
      totalChars += core.length;
    }
    return batch;
  }

  function requestTranslations(texts) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', ENDPOINT, true);
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.timeout = 35000;
      xhr.onload = function () {
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error('translate HTTP ' + xhr.status));
          return;
        }
        try {
          var data = JSON.parse(xhr.responseText);
          if (!data || !Array.isArray(data.translations)) {
            reject(new Error('translate bad response'));
            return;
          }
          resolve(data.translations);
        } catch (e) {
          reject(e);
        }
      };
      xhr.onerror = function () { reject(new Error('translate network error')); };
      xhr.ontimeout = function () { reject(new Error('translate timeout')); };
      try {
        xhr.send(JSON.stringify({ texts: texts, targetLang: targetLang }));
      } catch (e) {
        reject(e);
      }
    });
  }

  function flushBatch() {
    if (inFlight || disabled) return;
    var batch = takeBatch();
    if (batch.length === 0) return;

    inFlight = true;
    requestTranslations(batch).then(function (translations) {
      consecutiveFailures = 0;
      inFlight = false;
      for (var i = 0; i < batch.length; i++) {
        var core = batch[i];
        var translated = typeof translations[i] === 'string' && translations[i] ? translations[i] : core;
        setCached(core, translated);
        applyTranslation(core, translated);
      }
      if (queuedCores.length > 0) scheduleFlush();
    }).catch(function () {
      inFlight = false;
      consecutiveFailures++;
      if (consecutiveFailures >= 3) {
        disabled = true;
        return;
      }
      // Keep the node records and retry the same cores after a short backoff.
      setTimeout(function () {
        for (var i = 0; i < batch.length; i++) {
          var core = batch[i];
          if (!queuedSet[core] && targetsByCore[core]) {
            queuedSet[core] = true;
            queuedCores.unshift(core);
          }
        }
        scheduleFlush();
      }, 1500 * consecutiveFailures);
    });
  }

  // ---- Mutation observer -------------------------------------------------

  var observer = null;
  var pendingRoots = [];
  var pendingRootSet = typeof Set !== 'undefined' ? new Set() : null;
  var scanTimer = null;

  function queueRoot(node) {
    if (!node) return;
    if (pendingRootSet) {
      if (pendingRootSet.has(node)) return;
      pendingRootSet.add(node);
    }
    pendingRoots.push(node);
    if (scanTimer) return;
    scanTimer = setTimeout(function () {
      scanTimer = null;
      var roots = pendingRoots;
      pendingRoots = [];
      if (pendingRootSet) pendingRootSet.clear();
      for (var i = 0; i < roots.length; i++) scanNode(roots[i]);
    }, 100);
  }

  function onMutations(mutations) {
    for (var i = 0; i < mutations.length; i++) {
      var m = mutations[i];
      if (m.type === 'characterData') {
        queueRoot(m.target);
      } else if (m.type === 'childList') {
        for (var j = 0; j < m.addedNodes.length; j++) {
          var added = m.addedNodes[j];
          if (added.nodeType === 3) queueRoot(added);
          else if (added.nodeType === 1) queueRoot(added);
        }
      } else if (m.type === 'attributes' && m.attributeName) {
        if (m.attributeName === 'title' || m.attributeName === 'placeholder' || m.attributeName === 'aria-label') {
          scanAttribute(m.target, m.attributeName);
        }
      }
    }
  }

  function observeTarget() {
    return document.body || document.documentElement;
  }

  function disconnectObserver() {
    if (observer) observer.disconnect();
  }

  function reconnectObserver() {
    if (!observer || !observerActiveRoot) return;
    observer.observe(observerActiveRoot, OBSERVER_OPTIONS);
    try { observer.takeRecords(); } catch (e) { /* ignore */ }
  }

  var OBSERVER_OPTIONS = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['title', 'placeholder', 'aria-label']
  };
  var observerActiveRoot = null;

  function startObserver() {
    if (observer || typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver(onMutations);
    observerActiveRoot = observeTarget();
    if (!observerActiveRoot) return;
    observer.observe(observerActiveRoot, OBSERVER_OPTIONS);
  }

  function start() {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', start, { once: true });
      return;
    }
    // Translate document title too (it lives in <head>, outside the body scan).
    var titleEl = document.querySelector('title');
    if (titleEl && titleEl.firstChild) {
      var titleText = titleEl.firstChild;
      if (titleText.nodeType === 3) scanTextNode(titleText);
      var titleObserver = new MutationObserver(function () {
        if (titleEl.firstChild && titleEl.firstChild.nodeType === 3) scanTextNode(titleEl.firstChild);
      });
      titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
      try { titleObserver.takeRecords(); } catch (e) { /* ignore */ }
    }
    scanNode(document.body);
    startObserver();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
