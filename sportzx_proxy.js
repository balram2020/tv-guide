// Prefer the local server when the guide is opened from disk or on loopback.
const SPORTZX_PROXY = (() => {
  const local = 'http://127.0.0.1:8765/proxy/';
  const fromFile = location.protocol === 'file:';
  const onLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  let selected = null, pending = null, retryAfter = 0;
  let message = 'Checking playback routes…';

  function candidates() {
    const choices = [];
    if (fromFile) choices.push(local);
    if (onLoopback) choices.push(location.origin + '/proxy/');
    try {
      const saved = localStorage.getItem('jio_proxy_url');
      if (saved && /^https?:\/\//i.test(saved)) choices.push(saved);
    } catch {}
    if (!fromFile && !onLoopback && !location.hostname.endsWith('github.io')) choices.push(location.origin + '/proxy/');
    choices.push('https://tv-guide-2rm.pages.dev/proxy/', 'https://tvguide-live.pages.dev/proxy/');
    return [...new Set(choices.map(value => value.endsWith('/') ? value : value + '/'))];
  }

  async function healthy(base, allowLegacy = true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), base === local ? 1200 : 3200);
    try {
      const options = { signal: controller.signal, cache: 'no-store', credentials: 'omit' };
      const response = await fetch(base + '?health=1', options);
      if (response.ok && (await response.text()).trim() === 'TV_GUIDE_PROXY_OK') return true;
      // Older deployments only implement the URL endpoint.
      if (allowLegacy && (response.status === 400 || response.status === 404)) {
        const legacy = await fetch(base + '?url=https%3A%2F%2Fexample.com%2F', options);
        return legacy.ok && (await legacy.text()).includes('Example Domain');
      }
    } catch {
      // Network, CORS or timeout. Direct HTTPS playback is still possible.
    } finally { clearTimeout(timer); }
    return false;
  }

  // Only probe the helper after the user selects a local-only feed. Require
  // its health marker before handing a stream to a loopback server.
  async function localPlayback({probeLoopback = true} = {}) {
    const choices = new Set();
    if (onLoopback) choices.add(location.origin + '/proxy/');
    try {
      const custom = localStorage.getItem('jio_proxy_url');
      if (custom && /^https?:\/\//i.test(custom)) choices.add(custom.endsWith('/') ? custom : custom + '/');
    } catch {}
    if (probeLoopback || fromFile || onLoopback) choices.add(local);
    for (const base of choices) {
      if (await healthy(base, false)) return base;
    }
    return null;
  }

  async function detect() {
    if (pending) return pending;
    if (Date.now() < retryAfter) return selected;
    pending = (async () => {
      for (const base of candidates()) {
        if (await healthy(base)) {
          selected = base;
          message = 'Proxy ready · ' + base;
          retryAfter = Date.now() + 60000;
          return base;
        }
      }
      selected = null;
      message = 'Direct playback only. HTTP and custom headers need a reachable proxy.';
      retryAfter = Date.now() + 10000;
      return null;
    })();
    try { return await pending; } finally { pending = null; }
  }
  function reset() { retryAfter = 0; selected = null; message = 'Checking playback routes…'; }
  return { detect, localPlayback, reset, current: () => selected, status: () => message };
})();
