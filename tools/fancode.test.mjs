import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url),'utf8');
const part = (a,b) => html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)));
const source = part('function sourcesOf(', 'function getRegionCats(');
const sample = {title:'Red XI vs Blue XI', match_id:'45', category:'Cricket', status:'LIVE',
  streams:{primary:'https://example.fancode.com/test/master.m3u8'}};

function fixture() {
  const timers = new Map(),calls = [],lock = {style:{display:'none'}};
  const ctx = {
    URL,AbortController,currentRegion:'in',currentChannel:null,
    INDIA_CHANNELS:[{id:45,name:'Regular'}],GLOBAL_CHANNELS:[],importedChannels:[],streamMarks:new Map(),
    document:{hidden:false,getElementById:()=>lock},
    setTimeout(fn,ms){timers.set(fn,ms);return fn;},clearTimeout(fn){timers.delete(fn);},
    renderGrid(){},renderSidebar(){},getFiltered(){return [];},
    fetch: async (url,options) => {
      calls.push({url,options});
      return {ok:true,headers:new Headers(),json:async()=>({matches:ctx.data})};
    },
    data:[sample]
  };
  const api=runInNewContext(source+'\n({parseFanCode,fanCode,allChs,refreshFanCode,stopFanCode,retryFanCode})',ctx);
  return {...api,ctx,timers,calls,lock};
}

test('only live cricket is added in India, with one stable ID per match',async()=>{
  const p=fixture();
  p.ctx.data=[sample,{...sample,status:'PAUSED'},{...sample,match_id:46,status:'UPCOMING'},
    {...sample,match_id:47,category:'Football'},{...sample,title:'Red XI vs Blue XI (English)'}];
  await p.refreshFanCode();
  assert.deepEqual(Array.from(p.allChs(),c=>c.id),[-45,45]);
  assert.equal(p.allChs()[0].cat,'sports');
  assert.equal(p.allChs()[0].name,'FanCode · Red XI vs Blue XI (English)');
  assert.equal(p.calls[0].options.credentials,'omit');
  assert.equal(p.calls[0].options.redirect,'error');
  assert.deepEqual([...p.timers.values()],[300000]);
  p.ctx.currentRegion='global';
  assert.equal(p.allChs().length,0);
  await p.refreshFanCode();
  assert.equal(p.calls.length,1);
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
    assert.equal(parseFanCode({matches:[{...sample,streams:{primary}}]}).length,0);
  }
  const [safe] = parseFanCode({matches:[null,{...sample,match_id:'bad'},{...sample,match_id:0},
    {...sample,ua:'ignore',referer:'ignore',proxy:true,streams:{primary:'invalid',fancode_cdn:sample.streams.primary}}]});
  assert.equal(safe.id,-45);
  assert.equal(safe.url,sample.streams.primary);
  for (const key of ['ua','referer','proxy','servers']) assert.ok(!(key in safe));
});

test('refresh replaces a rotated URL without interrupting playback and drops ended matches',async()=>{
  const p=fixture();
  await p.refreshFanCode();
  const selected=p.ctx.currentChannel=p.allChs()[0];
  const next='https://example.fancode.com/test/next.m3u8';
  p.ctx.data=[{...sample,streams:{primary:next}}];
  let retried=0;
  p.ctx.retry=()=>{retried++;};
  await p.retryFanCode();
  assert.equal(retried,1);
  assert.equal(p.allChs()[0].url,next);
  assert.equal(selected.url,sample.streams.primary);
  p.ctx.data=[];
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
