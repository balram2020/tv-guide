// Convert the saved, unchecked SportzX runtime capture into a browsable
// catalogue and an M3U playlist. Pass the capture directory as the argument.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const capture = process.argv[2];
if (!capture) throw new Error('Usage: node tools/build_raw_sportzx.mjs <capture-directory>');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const candidates = JSON.parse(readFileSync(resolve(capture, 'candidates.json'), 'utf8'));
const ui = JSON.parse(readFileSync(resolve(capture, 'extra.json'), 'utf8'));
function checked(filename) {
  const path = resolve(capture, filename);
  return existsSync(path) ? new Map(readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))) : new Map();
}
const first = checked('first.log');
const second = checked('second.log');
const video = checked('video.log');
const extraFirst = checked('more1.log');
const extraSecond = checked('more2.log');
const rows = [];
for (const [url, aliases] of Object.entries({ ...candidates, ...ui })) {
  const channel = aliases[0];
  const cleanHeader = value => String(value || '').replace(/[\r\n]/g, '').replace(/^(?:#EXTVLCOPT:http-user-agent=)+/i, '').trim();
  const headers = [...new Map(aliases.map(alias => {
    const setting = { ua: cleanHeader(alias.ua), referer: String(alias.referer || '').replace(/[\r\n]/g, '').trim() };
    return [JSON.stringify(setting), setting];
  })).values()];
  const name = String(channel.name || 'Unnamed channel').replace(/[\r\n]/g, ' ').trim();
  const group = String(channel.group || 'Uncategorized').replace(/[\r\n"]/g, ' ').trim();
  const region = /^(?:IN|IND|INDIA)$/i.test(channel.country || '') ||
    /\.in(?:@|$)/i.test(channel.tvg || '') || ['5', '95'].includes(channel.source)
    || /^(?:star(?:plus| bharat| jalsha| vijay| maa| pravah| sports)|zee(?: |tv)|sony(?: | sab| entertainment))/i.test(name)
    ? 'in' : 'global';
  const initial = first.get(url) || extraFirst.get(url);
  const followup = second.get(url) || extraSecond.get(url);
  const captureRank = video.get(url)?.ok ? 3 : followup?.ok ? 2 : initial?.ok ? 1 : 0;
  rows.push({ name, url, group, region, source: String(channel.source), headers, captureRank, captureError: initial?.err || '' });
}
rows.sort((a, b) => (a.region === 'in' ? 0 : 1) - (b.region === 'in' ? 0 : 1) || a.name.localeCompare(b.name));
const m3u = ['#EXTM3U', ...rows.flatMap(row => [
  `#EXTINF:-1 group-title="${row.group}" tvg-country="${row.region === 'in' ? 'IN' : ''}",${row.name}`,
  ...(row.headers[0]?.ua ? [`#EXTVLCOPT:http-user-agent=${row.headers[0].ua}`] : []),
  ...(row.headers[0]?.referer ? [`#EXTVLCOPT:http-referrer=${row.headers[0].referer}`] : []),
  row.url
])].join('\n') + '\n';
writeFileSync(resolve(root, 'extracted/sportzx-raw.m3u'), m3u);
writeFileSync(resolve(root, 'sportzx_raw_data.js'), 'const SPORTZX_RAW_LINKS = ' + JSON.stringify(rows) + ';\n');
console.log(`Saved ${rows.length} unchecked SportzX URLs (${rows.filter(row => row.region === 'in').length} tagged India).`);
