/**
 * Loads the shared runtime translation layer (`/auto-translate.js`).
 *
 * The script is served as a static asset so the dashboard, plugin windows,
 * /pro, /blog and /docs all share one implementation. Under the site CSP the
 * trusted module script may create this script element via `strict-dynamic`.
 */

const LOADED_FLAG = '__wmAutoTranslateLoaded';

export function installAutoTranslateBoot(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const w = window as Window & { [LOADED_FLAG]?: boolean };

  const load = (): void => {
    if (w[LOADED_FLAG]) return;
    w[LOADED_FLAG] = true;
    if (document.querySelector('script[data-wm-auto-translate]')) return;
    const script = document.createElement('script');
    script.src = '/auto-translate.js';
    script.async = true;
    script.setAttribute('data-wm-auto-translate', '1');
    (document.head || document.documentElement).appendChild(script);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', load, { once: true });
  } else {
    load();
  }
}

installAutoTranslateBoot();
