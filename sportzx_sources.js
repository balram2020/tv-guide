// Keep captured rows intact. A stream candidate always carries its own request settings.
const SPORTZX_SOURCES = (() => {
  const rows = typeof SPORTZX_RAW_LINKS === 'undefined' ? [] : SPORTZX_RAW_LINKS;
  const guide = typeof INDIA_CHANNELS === 'undefined' ? [] : INDIA_CHANNELS;
  const archived = typeof SPORTZX_CHANNELS === 'undefined' ? [] :
    [...SPORTZX_CHANNELS.in, ...SPORTZX_CHANNELS.global];
  const archiveInfo = new Map(archived.flatMap(ch => ch.servers.map(s => [s.url, s])));
  const byChannel = new Map();
  const captured = new Map(rows.map(row => [row.url, row]));
  const storageKey = 'sportzx_check_v2_' + rows.length + '_' + (rows[0]?.url || '') + '_' + (rows.at(-1)?.url || '');

  function nameKey(name, india) {
    // Quality and schedule tags vary by playlist. Keep language, edition and channel numbers.
    const key = name.toLowerCase().replace(/\s*\((?:\d+[pi]|hd|sd|fhd|4k)\)|\s*\[(?:geo-blocked|not 24\/7)\]/gi, '')
      .trim().replace(/\s+(?:fhd|hd|sd|4k)$/i, '');
    if (!india) return key;
    return key.replace(/\s*\(india\)$/, '').replace(/[^\p{L}\p{N}+&]/gu, '')
      .replace(/^set$/, 'sonyentertainmenttelevision')
      .replace(/^sony(?:sports(?:ten)?|ten)([1-5])$/, 'sonysportsten$1')
      .replace(/^timesnownews$/, 'timesnow');
  }
  function channelKey(row) {
    const india = row.region === 'in';
    return JSON.stringify([row.region, india ? '' : row.group, nameKey(row.name, india)]);
  }
  for (const row of rows) {
    const key = channelKey(row);
    if (!byChannel.has(key)) byChannel.set(key, []);
    byChannel.get(key).push(row);
  }
  for (const ch of guide) {
    const group = byChannel.get(channelKey(ch));
    if (!group) continue;
    const sources = [ch, ...(ch.mirrors || []).map(url => ({url})), ...(ch.servers || [])];
    for (const source of sources) {
      if (!/^https?:\/\//i.test(source.url) || group.some(s => s.url === source.url)) continue;
      // Never assign a known URL for a different channel as a backup.
      const prior = captured.get(source.url);
      if (prior && channelKey(prior) !== channelKey(ch)) continue;
      group.push({name: ch.name, region: 'in', url: source.url, guide: true,
        headers: [{ua: source.ua || '', referer: source.referer || ''}]});
    }
  }
  const alternatives = new Map();
  function backups(row) {
    if (!alternatives.has(row)) {
      const matches = (byChannel.get(channelKey(row)) || []).filter(s => s.url !== row.url);
      alternatives.set(row, matches.sort((a, b) => score(b) - score(a)));
    }
    return alternatives.get(row);
  }
  function score(s) {
    return (s.captureRank === 3 ? 10 : s.guide ? 6 : s.captureRank || 0) +
      (s.url.startsWith('https:') ? 1 : 0);
  }
  function description(source) {
    return (source.guide ? 'TV Guide' : 'SportzX') + ' · ' + new URL(source.url).host;
  }

  // A direct request does not have to wait for proxy discovery.
  async function* routes(source) {
    const settings = source.headers?.length ? source.headers : [{}];
    const direct = source.url.startsWith('https:') && settings.some(h => !h.ua && !h.referer);
    const preferProxy = archiveInfo.get(source.url)?.proxy;
    if (direct && !preferProxy) yield {url: source.url, mode: 'direct'};
    const base = await SPORTZX_PROXY.detect();
    if (base) {
      for (const header of settings) {
        const params = new URLSearchParams({url: source.url});
        if (header.ua) params.set('ua', header.ua);
        if (header.referer) params.set('ref', header.referer);
        yield {url: base + '?' + params, mode: 'proxy'};
      }
    }
    if (direct && preferProxy) yield {url: source.url, mode: 'direct'};
  }

  function saved() {
    try { return JSON.parse(localStorage.getItem(storageKey) || '{}') || {}; }
    catch { return {}; }
  }
  const groups = new Map();
  for (const row of rows) {
    const key = row.group.toLowerCase();
    if (!groups.has(key) || row.group !== row.group.toUpperCase()) groups.set(key, row.group);
  }
  function addFilters(category, availability) {
    for (const label of [...groups.values()].sort()) category.add(new Option(label, label.toLowerCase()));
    availability.add(new Option('With backups', 'backups'));
    availability.add(new Option('Single source', 'single'));
  }
  function matchesFilters(row, category, availability) {
    return (category === 'all' || row.group.toLowerCase() === category) &&
      (availability === 'all' || (availability === 'backups') === (backups(row).length > 0));
  }
  return {rows, storageKey, saved, backups, routes, description, addFilters, matchesFilters};
})();
