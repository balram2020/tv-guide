// Select a reachable CORS proxy before using it for browser HLS requests.
const SPORTZX_PROXY = (() => {
  let selected = null;
  let message = 'Not checked';
  let pending = null;
  let checked = false;
  function candidates() {
    const choices = [];
    try { const saved = localStorage.getItem('jio_proxy_url'); if (saved) choices.push(saved); } catch {}
    const host = location.hostname;
    if (location.protocol !== 'file:' && !host.endsWith('github.io')) choices.push(location.origin + '/proxy/');
    choices.push('https://tv-guide-2rm.pages.dev/proxy/');
    choices.push('https://tvguide-live.pages.dev/proxy/');
    return [...new Set(choices.map(value => value.endsWith('/') ? value : value + '/'))];
  }
  async function detect() {
    if (checked) return selected;
    if (pending) return pending;
    pending = (async () => {
      const failures = [];
      for (const base of candidates()) {
        const probes = [
          { url: base + '?health=1', marker: 'TV_GUIDE_PROXY_OK' },
          { url: base + '?url=' + encodeURIComponent('https://example.com/'), marker: 'Example Domain' },
        ];
        for (const probe of probes) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 6000);
          try {
            const response = await fetch(probe.url, { signal: controller.signal, cache: 'no-store' });
            const body = await response.text();
            if (response.ok && body.includes(probe.marker)) {
              selected = base;
              message = 'Proxy route ready: ' + base + ' · stream access is checked separately';
              try { localStorage.setItem('jio_proxy_url', base); } catch {}
              return base;
            }
            failures.push(base + ' returned HTTP ' + response.status);
          } catch (error) { failures.push(base + ': ' + (error.name === 'AbortError' ? 'timeout' : 'network/CORS error')); }
          finally { clearTimeout(timer); }
        }
      }
      selected = null;
      message = 'No proxy passed the health check. ' + failures.join(' · ');
      return null;
    })();
    try { return await pending; } finally { checked = true; pending = null; }
  }
  function reset() { checked = false; selected = null; message = 'Not checked'; }
  return { detect, reset, current: () => selected, status: () => message };
})();
