import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const load = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const html = load('index.html');
const data = load('channels_data.js');
const { india, global } = runInNewContext(data + '\n({ india: INDIA_CHANNELS, global: GLOBAL_CHANNELS })');

test('the guide exposes two regions and one card per channel', () => {
  assert.deepEqual([...html.matchAll(/class="region-tab" id="(\w+)"/g)].map(m => m[1]), ['tabIndia', 'tabGlobal']);
  assert.doesNotMatch(html, /<script src="sportzx_data\.js/);
  const ids = new Set(), names = new Set(), streams = new Set();
  for (const [region, rows] of [['in', india], ['global', global]]) {
    assert.ok(rows.length);
    for (const ch of rows) {
      assert.equal(ch.region, region);
      assert.ok(Number.isSafeInteger(ch.id) && !ids.has(ch.id), 'Duplicate or invalid ID ' + ch.id);
      ids.add(ch.id);
      const key = ch.name.normalize('NFKC').toLowerCase().replaceAll('&', 'and').replaceAll('+', 'plus')
        .replace(/\[(not 24\/7|geo-blocked)\]|\(india\)|\(\d+[pi]\)/g, '').replace(/[^\p{Letter}\p{Number}]/gu, '');
      assert.ok(key && !names.has(key), 'Duplicate or empty title at ID ' + ch.id);
      names.add(key);
      const sources = ch.servers || [ch, ...(ch.mirrors || []).map(url => ({url}))];
      assert.ok(sources.length);
      for (const source of sources) {
        assert.ok(/^https?:\/\//i.test(source.url) && !streams.has(source.url), 'Invalid or duplicate stream at ID ' + ch.id);
        streams.add(source.url);
      }
    }
  }
});

test('a saved selection from either legacy tab opens its matching region', () => {
  const selection = html.slice(html.indexOf('const savedRegion ='), html.indexOf('let currentCat ='));
  for (const [currentRegion, sportzxRegion, expected] of [
    ['sportzx','global','global'], ['sportzx','in','in'], ['in','global','in'], ['global',null,'global'], [null,null,'in']
  ]) {
    const values = {currentRegion, sportzxRegion};
    const actual = runInNewContext(selection + '\ncurrentRegion', {localStorage: {getItem: key => values[key]}});
    assert.equal(actual, expected);
  }
});

test('personal source preferences keep the settings of the promoted server', () => {
  const logic = html.slice(html.indexOf('function sourcesOf('), html.indexOf('function allChs('));
  const {includeInGuide} = runInNewContext(logic + '\n({includeInGuide})', {
    streamMarks: new Map([['old', 'broken'], ['new', 'working']])
  });
  const original = {id: 1, servers: [{url:'old', ua:'old-UA'}, {url:'new', ua:'new-UA', proxy:true}]};
  const kept = includeInGuide(original);
  assert.equal(kept.servers.length, 1);
  assert.equal(kept.servers[0].url, 'new');
  assert.equal(kept.ua, 'new-UA');
  assert.equal(kept.proxy, true);
  assert.equal(original.servers.length, 2);
  assert.equal(includeInGuide({url:'old'}), null);
});

test('restoring a saved archive source does not recreate a channel card', () => {
  const logic = html.slice(html.indexOf('function sourcesOf('), html.indexOf('function getRegionCats('));
  const context = {
    currentRegion:'in',
    INDIA_CHANNELS:[{id:12, name:'Example', url:'primary'}],
    GLOBAL_CHANNELS:[{id:34, name:'World', url:'moved'}],
    importedChannels:[{id:55, name:'Local', url:'mine', imported:true}],
    streamMarks: new Map([['backup','working'], ['moved','working']]),
    SPORTZX_RAW_LINKS:[
      {name:'Example (720p)', region:'in', url:'backup', headers:[{ua:'alternate'}]},
      {name:'World', region:'in', url:'moved'}
    ]
  };
  const {allChs} = runInNewContext(logic + '\n({allChs})', context);
  for (let n = 0; n < 2; n++) {
    const rows = allChs();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].id, 12);
    assert.equal(rows[0].servers.length, 2);
    assert.equal(rows[0].servers[0].ua, 'alternate');
    assert.equal(rows[1].url, 'mine');
  }
  assert.equal(context.INDIA_CHANNELS[0].servers, undefined);
});

test('India sports uses one searchable Sony 3 card and remote-playable Khel', () => {
  const match = html.slice(html.indexOf('function matchesChannel('), html.indexOf('function getFiltered('));
  const matchesChannel = runInNewContext(match + '\nmatchesChannel');
  const sports = india.filter(c => c.cat === 'sports');
  for (const query of ['sony sports 3', 'sony sports ten 3', 'sony ten 3']) {
    assert.deepEqual(Array.from(sports.filter(c => matchesChannel(c, query)), c => c.id), [665]);
  }
  const khel = sports.find(c => c.name === 'Star Sports Khel');
  assert.ok(khel);
  assert.ok(!khel.localProxy);
  assert.ok(matchesChannel(khel, 'star sports khel hindi'));
});

test('the local playback route requires a guide health response and stays channel-specific', async () => {
  const script = load('sportzx_proxy.js');
  const calls = [];
  let ready = false;
  const proxy = runInNewContext(script + '\nSPORTZX_PROXY', {
    location: new URL('https://guide.example/'),
    localStorage: {getItem: () => null},
    AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      calls.push(url);
      assert.equal(options.credentials, 'omit');
      const ok = ready || url.startsWith('https://guide.example/');
      return {ok, status:ok ? 200 : 404, text:async () => 'TV_GUIDE_PROXY_OK'};
    }
  });
  assert.equal(await proxy.detect(), 'https://guide.example/proxy/');
  assert.equal(calls.length, 1);
  assert.equal(await proxy.localPlayback(), null);
  assert.equal(calls.length, 2);
  ready = true;
  assert.equal(await proxy.localPlayback(), 'http://127.0.0.1:8765/proxy/');
  assert.equal(proxy.current(), 'https://guide.example/proxy/');
  assert.ok(calls.every(u => u.endsWith('?health=1')));
});
