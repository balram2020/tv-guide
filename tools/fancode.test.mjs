import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {createHash,webcrypto} from 'node:crypto';
import {runInNewContext} from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url),'utf8');
const part = (a,b) => html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)));
const source = part('function sourcesOf(', 'function getRegionCats(');
const sample = {title:'Red XI vs Blue XI', match_id:'45', category:'Cricket', status:'LIVE',
  streams:{primary:'https://example.fancode.com/test/master.m3u8'}};

const stream = 'https://example.test/red/master.m3u8';
const backup = 'https://example.test/blue/master.m3u8';
const pin = url => createHash('sha256').update(url).digest('hex');
const stamp = t => new Date(t).toISOString().slice(0,19).replaceAll('-','/').replace('T',' ')+' +0000';
function event(links=[stream]) {
  const now = Date.now();
  return {publish:1, geo:'ALL', eventInfo:{
    teamA:'Blue XI',teamB:'Red XI',eventName:'Cricket',startTime:stamp(now-60000),endTime:stamp(now+60000)
  },formats:links.map(link=>({geo:'IN',link,title:'Ignore this label',ua:'Ignore'}))};
}

function fixture() {
  const timers = new Map(),calls = [],lock = {style:{display:'none'}};
  const ctx = {
    URL,AbortController,crypto:webcrypto,TextEncoder,currentRegion:'in',currentChannel:null,
    INDIA_CHANNELS:[{id:45,name:'Regular'}],GLOBAL_CHANNELS:[],importedChannels:[],streamMarks:new Map(),
    document:{hidden:false,getElementById:()=>lock},
    setTimeout(fn,ms){timers.set(fn,ms);return fn;},clearTimeout(fn){timers.delete(fn);},
    renderGrid(){},renderSidebar(){},getFiltered(){return [];},
    fetch: async (url,options) => {
      calls.push({url,options});
      return {ok:true,headers:new Headers(),json:async()=>url.endsWith('/live_events.json') ? ctx.events : {matches:ctx.data}};
    },
    data:[sample], events:[event()]
  };
  const api=runInNewContext(source+'\n({parseFanCode,fanCode,allChs,refreshFanCode,stopFanCode,retryFanCode,attachBroadcasts,cricketBroadcasts})',ctx);
  api.cricketBroadcasts.set(pin(stream),'First');
  api.cricketBroadcasts.set(pin(backup),'Second');
  return {...api,ctx,timers,calls,lock};
}

test('only live cricket is added in India, with one stable ID per match',async()=>{
  const p=fixture();
  p.ctx.data=[sample,{...sample,status:'PAUSED'},{...sample,match_id:46,status:'UPCOMING'},
    {...sample,match_id:47,category:'Football'},{...sample,title:'Red XI vs Blue XI (English)'}];
  await p.refreshFanCode();
  assert.deepEqual(Array.from(p.allChs().filter(ch=>!ch.stationCard),c=>c.id),[-45,45]);
  assert.equal(p.allChs()[0].cat,'sports');
  assert.equal(p.allChs()[0].name,'FanCode · Red XI vs Blue XI (English)');
  assert.equal(p.calls[0].options.credentials,'omit');
  assert.equal(p.calls[0].options.redirect,'error');
  assert.deepEqual([...p.timers.values()],[300000]);
  p.ctx.currentRegion='global';
  assert.equal(p.allChs().length,0);
  await p.refreshFanCode();
  assert.equal(p.calls.length,2);
  p.stopFanCode();
  assert.equal(p.timers.size,0);
});

test('stale, invalid and untrusted events cannot supply requests or viewer instructions',()=>{
  const {parseFanCode}=fixture();
  assert.throws(()=>parseFanCode({'last update time':'12:34:56 AM 01-01-2020',matches:[sample]}),/Stale/);
  assert.throws(()=>parseFanCode({}),/Invalid/);
  for (const primary of ['http://example.fancode.com/a.m3u8','https://example.fancode.com.invalid/a.m3u8',
    'https://fakefancode.com/a.m3u8','https://example.fancode.com:1234/a.m3u8','https://127.0.0.1/a.m3u8',
    'https://example.fancode.com/a.m3u8?test=1','https://example.fancode.com/a.m3u8#part','invalid']) {
    assert.equal(parseFanCode({matches:[{...sample,streams:{primary}}]})[0].url,undefined);
  }
  const [safe] = parseFanCode({matches:[null,{...sample,match_id:'bad'},{...sample,match_id:0},
    {...sample,ua:'ignore',referer:'ignore',proxy:true,streams:{primary:'invalid',fancode_cdn:sample.streams.primary}}]});
  assert.equal(safe.id,-45);
  assert.equal(safe.url,undefined);
  for (const key of ['ua','referer','proxy','servers']) assert.ok(!(key in safe));
});

test('refresh replaces a rotated URL without interrupting playback and drops ended matches',async()=>{
  const p=fixture();
  await p.refreshFanCode();
  const selected=p.ctx.currentChannel=p.allChs()[0];
  p.ctx.events=[event([backup])];
  let retried=0;
  p.ctx.retry=()=>{retried++;};
  await p.retryFanCode();
  assert.equal(retried,1);
  assert.equal(p.allChs()[0].url,backup);
  assert.equal(selected.url,stream);
  p.ctx.data=[];
  p.ctx.events=[];
  await p.refreshFanCode();
  assert.equal(p.fanCode.status,'ready');
  assert.equal(p.fanCode.matches.length,0);
  p.ctx.fetch=async()=>({ok:false});
  await p.refreshFanCode();
  assert.equal(p.fanCode.status,'error');
  assert.equal(p.allChs().length,1);
});

test('hidden, locked, or superseded sessions do not update the grid',async()=>{
  const p=fixture();
  p.lock.style.display='flex';
  await p.refreshFanCode();
  p.lock.style.display='none';
  p.ctx.document.hidden=true;
  await p.refreshFanCode();
  assert.equal(p.calls.length,0);
  p.ctx.document.hidden=false;
  const inFlight=p.refreshFanCode();
  p.stopFanCode();
  await inFlight;
  assert.ok(p.calls[0].options.signal.aborted);
  assert.equal(p.fanCode.matches.length,0);
  assert.equal(p.timers.size,0);
});

test('the FanCode shortcut opens India without autoplaying a match',()=>{
  const box={};
  let region;
  const startup=part('function showInitialGuide()', 'if (isAuthed)');
  runInNewContext(startup+'\nshowInitialGuide()',{
    location:{search:'?echo=1&watch=fancode'},URLSearchParams,
    document:{getElementById:()=>box},switchRegion:value=>{region=value;}
  });
  assert.equal(region,'in');
  assert.equal(box.value,'FanCode');
});

test('an active, reversed fixture gets only tested India sources and trusted labels',async()=>{
  const p=fixture();
  p.ctx.events=[event([stream,stream,'https://unknown.example/other.m3u8',backup])];
  await p.refreshFanCode();
  const [card]=p.allChs();
  assert.equal(card.url,stream);
  assert.deepEqual(Array.from(card.servers,s=>s.station),['First','Second']);
  assert.equal(card.servers[0].ua,undefined);
  assert.ok(card.broadcastEnd>Date.now());
  for (const call of p.calls) {
    assert.equal(call.options.credentials,'omit');
    assert.equal(call.options.referrerPolicy,'no-referrer');
    assert.ok(call.url.startsWith('https://raw.githubusercontent.com/'));
  }
});

test('missing, expired, regional, unrelated and untested feeds keep a schedule-only card',async()=>{
  const p=fixture();
  const now=Date.now();
  const info=event().eventInfo;
  const wrongInfo=[{teamA:'Other XI'},{eventName:'Football'},{startTime:stamp(now+50000)},
    {endTime:stamp(now-50000)},{endTime:'invalid'}].map(change=>({...event(),eventInfo:{...info,...change}}));
  for (const row of [null,...wrongInfo,{...event(),geo:'GB'},{...event(),publish:0},
    {...event(),formats:[{geo:'GB',link:stream}]},event([stream+'?test=1']),event(['https://example.test/unknown.m3u8'])]) {
    p.ctx.events=[row];
    await p.refreshFanCode();
    assert.equal(p.fanCode.status,'ready');
    const card=p.allChs().find(c=>c.id===-45);
    assert.ok(card);
    assert.equal(card.url,undefined);
    assert.equal(card.servers,undefined);
  }
  assert.doesNotMatch(part('function fanCodeErrorUI()', 'function allChs()'),/www\.fancode\.com|sign-in/);
});

test('next and previous skip matches without a public broadcast',()=>{
  const channels=[{id:12},{id:-45,fanCodeTitle:'Red vs Blue'},{id:15}];
  const code=part('function prevCh()', '// ── IMPORT');
  const played=[];
  runInNewContext(code+'\nnextCh();currentChannel=currentFiltered[2];prevCh();',{
    currentChannel:channels[0],currentFiltered:channels,isTheaterActive:true,playChInTheater:id=>played.push(id)
  });
  assert.deepEqual(played,[15,12]);
});

test('a public game stays playable through a football-only, empty or unavailable FanCode feed',async()=>{
  const p=fixture();
  const normal=p.ctx.fetch;
  p.ctx.events=[event([stream,backup])];
  p.ctx.data=[{...sample,category:'Football'}];
  await p.refreshFanCode();
  const [game,first,second]=p.fanCode.matches;
  assert.equal(game.name,'Blue XI vs Red XI');
  assert.equal(game.servers.length,2);
  assert.deepEqual([first.name,second.name],['First','Second']);
  assert.ok(first.stationCard && second.stationCard);
  p.ctx.data=[];
  await p.refreshFanCode();
  assert.equal(p.fanCode.matches[0].id,game.id);
  p.ctx.fetch=async (url,opts)=>url.endsWith('fancode.json') ? {ok:false} : normal(url,opts);
  await p.refreshFanCode();
  assert.equal(p.fanCode.status,'ready');
  assert.equal(p.fanCode.matches[0].url,stream);
});

test('upcoming games have India schedule entries, with separate playable stations',async()=>{
  const p=fixture();
  const row=event();
  row.eventInfo.startTime=stamp(Date.now()+3600000);
  row.eventInfo.endTime=stamp(Date.now()+7200000);
  p.ctx.events=[row,row];
  p.ctx.data=[];
  await p.refreshFanCode();
  assert.equal(p.fanCode.matches.length,1);
  assert.equal(p.fanCode.matches[0].stationCard,true);
  assert.equal(p.fanCode.upcoming[0].title,'Blue XI vs Red XI');
  assert.ok(p.fanCode.upcoming[0].start>Date.now());
});

test('the AUS vs NZ shortcut opens only the matching playable game',async()=>{
  const p=fixture();
  p.ctx.data=[];
  const game=event();
  game.eventInfo.teamA='New Zealand';
  game.eventInfo.teamB='Australia';
  p.ctx.events=[event(),game];
  p.ctx.currentFiltered=[];
  const selected=[];
  p.ctx.renderGrid=()=>{p.ctx.currentFiltered=p.allChs();};
  p.ctx.onCardClick=id=>selected.push(p.ctx.currentFiltered.find(c=>c.id===id).name);
  p.fanCode.openFixture='australia / new zealand';
  await p.refreshFanCode();
  assert.deepEqual(selected,['New Zealand vs Australia']);
  assert.equal(p.fanCode.openFixture,null);
});
