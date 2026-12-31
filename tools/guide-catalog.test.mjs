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

test('India movie and pay channels keep their verified routes and categories', () => {
  const additions = {
    movies: ['Zee Biskope', 'Asianet Cinema', 'Gravitas Movies', 'FilmRise Westerns', 'Dark Matter TV', 'Wu Tang Collection'],
    documentary: ['Animal Planet India', 'Discovery Channel India', 'Discovery Science India', 'Discovery Turbo India', 'Investigation Discovery HD India'],
    kids: ['Discovery Kids India'],
    lifestyle: ['TLC India']
  };
  for (const [category, names] of Object.entries(additions)) {
    for (const name of names) {
      const channel = india.find(c => c.name === name);
      assert.ok(channel, name);
      assert.equal(channel.cat, category, name);
      const url = new URL(channel.url);
      assert.ok(url.pathname.endsWith('.m3u8'), name);
      assert.equal(!!channel.proxy, url.protocol === 'http:', name);
      assert.ok(!url.username && !url.password && !url.hash, name);
      assert.deepEqual([...url.searchParams.keys()], name === 'Wu Tang Collection' ? ['ads.xumo_channelId'] : [], name);
    }
  }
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
  assert.equal(await proxy.localPlayback({probeLoopback:false}), null);
  assert.equal(calls.length, 1, 'Device playback must not contact loopback on a hosted page');
  assert.equal(await proxy.localPlayback(), null);
  assert.equal(calls.length, 2);
  ready = true;
  assert.equal(await proxy.localPlayback(), 'http://127.0.0.1:8765/proxy/');
  assert.equal(proxy.current(), 'https://guide.example/proxy/');
  assert.ok(calls.every(u => u.endsWith('?health=1')));
});

test('every channel category maps to an active UI sidebar category', () => {
  const catsSrc = html.slice(html.indexOf('const INDIA_CATS ='), html.indexOf('const PAGE_SIZE ='));
  const { INDIA_CATS, GLOBAL_CATS } = runInNewContext(catsSrc + '\n({ INDIA_CATS, GLOBAL_CATS })');
  const validIn = new Set(INDIA_CATS.map(c => c.id));
  const validGl = new Set(GLOBAL_CATS.map(c => c.id));
  for (const ch of india) assert.ok(validIn.has(ch.cat), `Invalid India cat ${ch.cat} on ID ${ch.id}`);
  for (const ch of global) assert.ok(validGl.has(ch.cat), `Invalid Global cat ${ch.cat} on ID ${ch.id}`);
});

test('verified SportzX additions preserve Sony Max servers and add missing India sports', () => {
  const sonyMax = india.find(c => c.id === 700001);
  assert.ok(sonyMax);
  assert.equal(sonyMax.servers?.length, 2);
  for (const name of [
    'Star Sports 1 HD', 'Star Sports 2 HD', 'Star Sports 3 HD',
    'Star Sports Select 1 HD', 'Star Sports Select 2 HD',
    'Sony Sports Ten 1 HD', 'Sony Sports Ten 2 HD', 'Sony Sports Ten 5 HD',
    'Sony Max 2', 'Hyder TV'
  ]) {
    assert.ok(india.some(c => c.name === name), `Missing added India channel: ${name}`);
  }
});

test('verified India feeds use the proxy and retain the correct channel identity', () => {
  const raw = runInNewContext(load('sportzx_raw_data.js') + '\nSPORTZX_RAW_LINKS');
  for (const [name, lang, cat, captured] of [
    ['Jalsha Movies HD', 'Bengali', 'movies', 'Jalsha Movies HD'],
    ['Star Movies HD', 'English', 'movies', 'Star Movies HD'],
    ['Star Movies Select HD', 'English', 'movies', 'Star Movies Select HD'],
    // This particular capture now broadcasts Sun Bangla. Sony Aath has its own feed.
    ['Sun Bangla', 'Bengali', 'entertainment', 'Sony Aath'],
    ['Zee Action', 'Hindi', 'movies'],
    ['Zee Classic', 'Hindi', 'movies']
  ]) {
    const channel = india.find(c => c.name === name);
    assert.ok(channel, name);
    assert.equal(channel.lang, lang);
    assert.equal(channel.cat, cat);
    assert.equal(channel.proxy, true);
    if (captured) {
      const source = raw.find(r => r.name === captured && r.url === channel.url);
      assert.ok(source, name + ' must use its verified feed');
      assert.ok(channel.ua && channel.ua === source.headers[0].ua, name + ' requires the captured user agent');
    }
  }
  assert.ok(india.some(c => c.name === 'Sony Aath'));
  const match = html.slice(html.indexOf('function matchesChannel('), html.indexOf('function getFiltered('));
  const matchesChannel = runInNewContext(match + '\nmatchesChannel');
  assert.deepEqual(Array.from(india.filter(c => matchesChannel(c, 'the q india')), c => c.name), ['Q TV']);
});

test('cricket uses HTTPS on the web, local playback on loopback and preserves declared audio codecs', async () => {
  const logic = html.slice(html.indexOf('function attachHlsStream('), html.indexOf('// ── DESKTOP PLAYER'));
  const played = [], errors = [];
  const web = 'https://guide.example/proxy/';
  let webCalls = 0, localCalls = 0;
  class Hls {
    static isSupported() { return true; }
    static Events = {MANIFEST_PARSED: 'parsed', ERROR: 'error'};
    loadSource(url) { played.push(url); }
    attachMedia() {}
    parsed = [];
    on(event, listener) { if (event === 'parsed') this.parsed.push(listener); }
    parse(...args) { for (const fn of this.parsed) fn(...args); }
    destroy() {}
  }
  const helper = 'http://127.0.0.1:8765/proxy/';
  const ctx = {
    Hls, URLSearchParams, setTimeout:() => 1, clearTimeout(){}, window: {Hls, location:{protocol:'http:'}, innerWidth:1366}, HLS_CONFIG: {}, streamRequestCounter: 0, isEchoMode: false,
    hls: null, echoHls: null, syncServer() {}, setDot() {},
    playbackOptions: () => ({}), bindQuality() {}, isCatalogSource: () => false,
    alternateRelay: () => null, fragmentLoader: () => null,
    sourcesOf: ch => [ch], buildPlaybackUrl: (_, url, force, base) => force && base,
    SPORTZX_PROXY: {
      localPlayback: async () => {localCalls++;return helper;},
      detect: async () => {webCalls++;return web;}
    }
  };
  const play = runInNewContext(logic + '\nattachHlsStream', ctx);
  const start = (ch, isTheater = false) => {
    ctx.currentChannel = ch;
    play({ch, isTheater, vid:{dataset:{}, addEventListener(){}}, serverIndex:0, onParsed() {},
      onFatalUI: (title, desc, url, offerLocal) => errors.push([title, offerLocal])});
  };
  for (const id of [301236, 301237, 300983]) {
    const ch = global.find(c => c.id === id);
    start(ch);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(played.pop(), helper);
    const levels = [{}, {audioCodec:'mp4a.40.2'}];
    ctx.hls.parse('parsed', {levels});
    assert.equal(levels[0].audioCodec, id === 301237 ? 'mp4a.40.5' : undefined);
    assert.equal(levels[1].audioCodec, 'mp4a.40.2');
  }
  ctx.window.location.protocol = 'https:';
  for (const echo of [true, false]) {
    ctx.isEchoMode = echo;
    for (const id of [301236, 301237, 300983]) {
      start(global.find(c => c.id === id), echo);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(played.pop(), web);
      const levels = [{}];
      (echo ? ctx.echoHls : ctx.hls).parse('parsed', {levels});
      assert.equal(levels[0].audioCodec, id === 301237 ? 'mp4a.40.5' : undefined);
    }
  }
  assert.equal(webCalls, 6);
  assert.equal(localCalls, 3, 'the hosted player must never probe the viewing device for a local helper');
  let resolveRoute;
  ctx.SPORTZX_PROXY.detect = () => new Promise(resolve => {resolveRoute = resolve;});
  start(global.find(c => c.id === 301236));
  ctx.currentChannel = null;
  resolveRoute(web);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(played.length, 0);
  ctx.SPORTZX_PROXY.detect = async () => null;
  start(global.find(c => c.id === 301236));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, [['Stream unavailable', true]]);
  assert.equal(played.length, 0);
});

test('local guide links select only known helper channels', () => {
  const code = html.slice(html.indexOf('function showInitialGuide('), html.indexOf('if (isAuthed)'));
  for (const [hostname, search, expected] of [
    ['127.0.0.1', '?channel=301237', 'WILLOW CRICKET 2'],
    ['127.0.0.1', '?channel=700148', ''],
    ['127.0.0.1', '?channel=https://example.org', ''],
    ['guide.example', '?channel=301237', '']
  ]) {
    const box = {value:''};
    let region;
    runInNewContext(code + '\nshowInitialGuide()', {
      location:{hostname, search}, URLSearchParams, GLOBAL_CHANNELS:global,
      currentRegion:'in', document:{getElementById: () => box}, switchRegion: r => {region = r;}
    });
    assert.equal(box.value, expected);
    assert.equal(region, expected ? 'global' : 'in');
  }
});

const cricketCode = html.slice(html.indexOf('const CRICKET_IDS ='), html.indexOf('function openLocalGuide('));

test('mpv receives only public master URLs with the selected cricket channel first', () => {
  for (const id of [301236, 301237, 300983]) {
    const selected = global.find(c => c.id === id);
    let intent;
    const player = runInNewContext(cricketCode + '\n({cricketPlaylist, openCricketMpv, devicePlayerUI})', {
      GLOBAL_CHANNELS:global, currentChannel:{id, url:'https://untrusted.example/'},
      location:{assign: value => { intent = value; }}, navigator:{userAgent:'Android'}
    });
    const lines = player.cricketPlaylist(id).trim().split('\n');
    assert.equal(lines.length, 7);
    assert.equal(lines[0], '#EXTM3U');
    assert.equal(lines[1], '#EXTINF:-1,' + selected.name);
    assert.ok(lines[2] === selected.url);
    const urls = [lines[2], lines[4], lines[6]];
    assert.equal(new Set(urls).size, 3);
    assert.ok(urls.every(url => global.some(c => c.localProxy && c.url === url)));
    assert.match(player.devicePlayerUI(), /Open in mpv/);
    assert.match(player.devicePlayerUI(), /Save cricket playlist/);
    assert.equal(intent, undefined);
    player.openCricketMpv();
    assert.ok(intent === 'intent:' + selected.url.slice(6) +
      '#Intent;scheme=https;type=application/vnd.apple.mpegurl;package=is.xyz.mpv;end');
  }
});

test('cricket handoff rejects imports, private URLs, query strings and injected directives', () => {
  for (const url of ['http://localhost/live.m3u8', 'https://example.org/feed.m3u8',
    'https://raw.githubusercontent.com/example/test.m3u8?private=1',
    'https://raw.githubusercontent.com/example/test.m3u8#Intent;end',
    'https://raw.githubusercontent.com/example/test.m3u8\n#EXTVLCOPT:test']) {
    const player = runInNewContext(cricketCode + '\n({cricketPlaylist, openCricketMpv})', {
      GLOBAL_CHANNELS:[{id:301236,localProxy:true,url}], currentChannel:{id:301236},
      location:{assign: () => assert.fail('unsafe launch')}
    });
    assert.equal(player.cricketPlaylist(301236), '');
    assert.equal(player.cricketPlaylist(700148), '');
    player.openCricketMpv();
  }
});

test('device links open only exact built-in cricket IDs after normal guide startup', () => {
  const startup = html.slice(html.indexOf('function showInitialGuide('), html.indexOf('if (isAuthed)'));
  for (const watch of ['301236','301237','300983','0301236','700148','https://example.org']) {
    let opened;
    runInNewContext(cricketCode + startup + '\nshowInitialGuide()', {
      location:{hostname:'guide.example',search:'?watch='+encodeURIComponent(watch)}, URLSearchParams,
      GLOBAL_CHANNELS:global, currentFiltered:global, currentRegion:'in', switchRegion() {},
      document:{getElementById:() => ({})}, onCardClick:id => {opened = id;}
    });
    assert.equal(opened, ['301236','301237','300983'].includes(watch) ? Number(watch) : undefined);
  }
});

test('explicit device mode keeps local guide and saved proxy support', async () => {
  for (const [origin, custom, expected] of [
    ['http://127.0.0.1:8765', null, 'http://127.0.0.1:8765/proxy/'],
    ['https://guide.example','https://helper.example/proxy','https://helper.example/proxy/']
  ]) {
    const calls = [];
    const proxy = runInNewContext(load('sportzx_proxy.js') + '\nSPORTZX_PROXY', {
      location:new URL(origin), localStorage:{getItem:() => custom}, AbortController, setTimeout, clearTimeout,
      fetch:async url => {calls.push(url); return {ok:true, text:async () => 'TV_GUIDE_PROXY_OK'};}
    });
    assert.equal(await proxy.localPlayback({probeLoopback:false}), expected);
    assert.deepEqual(calls,[expected + '?health=1']);
  }
});

test('the Echo cricket link opens the three matching channels without launching another app', () => {
  const startup = html.slice(html.indexOf('function showInitialGuide('), html.indexOf('if (isAuthed)'));
  const box = {value:''};
  let region;
  runInNewContext(startup + '\nshowInitialGuide()', {
    location:{hostname:'guide.example', search:'?echo=1&watch=cricket'}, URLSearchParams,
    document:{getElementById:() => box}, switchRegion:r => {region = r;}
  });
  assert.equal(region, 'global');
  assert.equal(box.value, 'cricket');
  assert.ok([301236,301237,300983].every(id => global.find(c => c.id === id).name.toLowerCase().includes(box.value)));
});

test('India Sports puts every Willow station and Sky Cricket first without moving the originals', () => {
  const box = {value:''};
  const ctx = {
    INDIA_CHANNELS:india, GLOBAL_CHANNELS:global, currentRegion:'in', currentCat:'sports',
    importedChannels:[], streamMarks:new Map(), document:{getElementById:()=>box}
  };
  const source = html.slice(html.indexOf('function sourcesOf('),html.indexOf('function getRegionCats(')) +
    html.slice(html.indexOf('function matchesChannel('),html.indexOf('function setLayout('));
  const filter = runInNewContext(source+'\ngetFiltered',ctx);
  const shared = global.filter(c => /willow|sky sports cricket/i.test(c.name));
  const expected = Array.from(shared,c=>c.id).sort();
  assert.equal(expected.length,7);
  const sports = filter();
  assert.deepEqual(Array.from(sports.slice(0,7),c=>c.id).sort(),expected);
  for (const original of shared) {
    const copies = sports.filter(c=>c.id===original.id);
    assert.equal(copies.length,1);
    assert.equal(copies[0].region,'in');
    assert.equal(copies[0].cat,'sports');
    assert.ok(copies[0].url===original.url && copies[0].servers===original.servers);
    assert.equal(copies[0].localProxy,original.localProxy);
    assert.equal(copies[0].audioCodecFallback,original.audioCodecFallback);
  }
  for (const [search,ids] of [['skycricket',[300983]],['sky cricket',[300983]],
    ['willow2',[301237]],['willowcricket',[301236,301237]],['willow sports (australia)',[301238]]]) {
    box.value=search;
    assert.deepEqual(Array.from(filter(),c=>c.id).sort(),ids);
  }
  box.value='willow';
  assert.equal(filter().length,6);
  ctx.currentCat='all';
  assert.equal(filter().length,6);
  ctx.currentCat='news';
  assert.equal(filter().length,0);
  ctx.currentRegion='global';
  ctx.currentCat='sports';
  assert.equal(filter().length,6);
  for (const original of shared) assert.equal(original.region,'global');
  assert.ok(filter().every(c=>!c.indiaSportsExtra));
});

test('the India Sports link clears previous searches and opens Sports without autoplay',()=>{
  const startup=html.slice(html.indexOf('function showInitialGuide('),html.indexOf('if (isAuthed)'));
  const box={value:'FanCode'}, calls=[];
  runInNewContext(startup+'\nshowInitialGuide()',{
    location:{search:'?echo=1&watch=india-sports'},URLSearchParams,
    document:{getElementById:()=>box}, switchRegion:r=>calls.push(r),selCat:c=>calls.push(c)
  });
  assert.deepEqual(calls,['in','sports']);
  assert.equal(box.value,'');
});
