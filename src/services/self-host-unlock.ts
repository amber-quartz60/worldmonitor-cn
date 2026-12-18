/**
 * Runtime self-host unlock flag.
 *
 * The Docker all-in-one image serves `/selfhost-config.js` from nginx with
 * `window.__WM_SELF_HOST_UNLOCK__` derived from the runtime
 * `WM_SELF_HOST_UNLOCK=1` environment variable. The static default file sets
 * it to false for hosted/dev builds.
 */
export function isSelfHostUnlocked(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as Window & { __WM_SELF_HOST_UNLOCK__?: unknown };
  return w.__WM_SELF_HOST_UNLOCK__ === true;
}
