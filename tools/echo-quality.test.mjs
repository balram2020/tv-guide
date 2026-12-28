import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const playback = html.slice(html.indexOf('const echoQualityKey'), html.indexOf('// ── DESKTOP PLAYER'));
const first = 'https://tv-guide-2rm.pages.dev/proxy/';
const second = 'https://tvguide-live.pages.dev/proxy/';

function player(heights, base = first) {
  const events = new Map(), timers = new Map(), instances = [], errors = [];
  const vid = {
    dataset:{}, videoHeight:heights.at(-1), currentTime:5, readyState:2,
    addEventListener:(k,v) => events.set(k,v), removeEventListener:k => events.delete(k)
  };
  const select = {replaceChildren(...items) {this.options = items;}, blur(){}};
  const control = {}, status = {};
  const elements = {echoQuality:select, echoQualityControl:control, echoResolution:status};
  const ch = {id:301236, localProxy:true, url:'https://example.test/live.m3u8'};
  let saved = null, retries = 0, timerId = 0;
  class Hls {
    static isSupported() {return true;}
    static Events = {MANIFEST_PARSED:'parsed', ERROR:'error', LEVEL_SWITCHED:'switch', DESTROYING:'destroy'};
    static ErrorTypes = {NETWORK_ERROR:'networkError'};
    static ErrorDetails = {KEY_LOAD_ERROR:'keyError'};
    constructor(config) {
      this.config = config;
      this.listeners = {};
      this.currentLevel = heights.length - 1;
      instances.push(this);
    }
    loadSource(url) { this.url = url; }
    attachMedia() {}
    on(name, fn) {(this.listeners[name] ||= []).push(fn);}
    emit(name, data) {for (const fn of this.listeners[name] || []) fn(name,data);}
    destroy() {this.emit('destroy');}
  }
  const ctx = {
    Hls, window:{Hls,location:{protocol:'https:'}}, HLS_CONFIG:{}, isEchoMode:true, echoHls:null,
    currentChannel:ch, streamRequestCounter:0, sourcesOf:c=>[c], cricketChannel:()=>ch, syncServer(){},
    SPORTZX_PROXY:{detect:async()=>base}, buildPlaybackUrl:(_c,_url,_forced,route)=>route,
    showToast(){}, setDot(){}, resetOverlayTimer(){}, retry(){retries++;},
    document:{getElementById:key=>elements[key]}, localStorage:{getItem:()=>saved,setItem:(_k,v)=>{saved=v;}},
    Option:class {constructor(label,value) {Object.assign(this,{label,value});}},
    setTimeout:(fn,ms)=>{timers.set(++timerId,{fn,ms});return timerId;}, clearTimeout:id=>timers.delete(id)
  };
  const api = runInNewContext(playback+'\n({attachHlsStream,echoPlaybackOptions})',ctx);
  return {
    vid,select,control,status,timers,instances,errors,events, options:api.echoPlaybackOptions,
    get retries(){return retries;},
    async start() {
      api.attachHlsStream({ch,vid,isTheater:true,serverIndex:0,onParsed(){},onFatalUI:title=>errors.push(title)});
      await new Promise(r=>setImmediate(r));
      ctx.echoHls.emit('parsed',{levels:heights.map(height=>({height}))});
      return ctx.echoHls;
    },
    choose(value) {select.value=value;select.onchange();},
    advance(ms) {
      for(const [id,t] of timers) if(t.ms===ms) {timers.delete(id);t.fn();}
    }
  };
}

test('Echo lists real lower ceilings and restores the chosen ceiling after a stall', async () => {
  const p = player([240,360,480,720,1080]);
  const inst = await p.start();
  assert.deepEqual(p.select.options.map(o=>o.value),['auto','buffer','720','480','360','240']);
  p.choose('720');
  assert.equal(inst.autoLevelCapping,3);
  inst.emit('error',{details:'bufferStalledError'});
  assert.equal(inst.autoLevelCapping,2);
  assert.equal(inst.nextAutoLevel,2);
  p.advance(45000);
  assert.equal(inst.autoLevelCapping,3);
  p.choose('auto');
  assert.equal(inst.autoLevelCapping,-1);
  inst.destroy();
  assert.ok(p.control.hidden);
  assert.equal(p.timers.size,0);
  assert.equal(p.events.size,0);
});

test('a single feed reports its decoded resolution and offers a longer buffer without fake resolutions', async () => {
  const p = player([0]);
  await p.start();
  assert.deepEqual(p.select.options.map(o=>o.label),['Auto','Extra buffer']);
  p.vid.videoHeight=1080;
  p.events.get('resize')();
  assert.equal(p.status.textContent,'1080p only');
  const before=p.options();
  p.choose('buffer');
  assert.ok(p.options().liveSyncDurationCount>before.liveSyncDurationCount);
  assert.ok(p.options().maxBufferLength>before.maxBufferLength);
  assert.equal(p.retries,1);
});

test('a prolonged Echo stall switches only once and ignores a short interruption',async()=>{
  const p=player([720]);
  const original=await p.start();
  original.emit('error',{details:'bufferStalledError'});
  p.events.get('playing')();
  p.advance(6000);
  assert.equal(p.instances.length,1);
  original.emit('error',{details:'bufferStalledError'});
  p.advance(6000);
  assert.deepEqual(p.instances.map(i=>i.url),[first,second]);
  p.instances[1].emit('error',{details:'bufferStalledError'});
  p.advance(6000);
  assert.equal(p.instances.length,2);
});

test('network failure can change public relays, never a custom route or denied feed',async()=>{
  for(const [url,status,count] of [[first,503,2],[second,0,2],[first,403,1],['https://custom.example/proxy/',503,1]]){
    const p=player([720],url);
    const inst=await p.start();
    inst.emit('error',{details:'manifestLoadError',type:'networkError',response:{code:status},fatal:status===403});
    assert.equal(p.instances.length,count);
    if (count===2) assert.equal(p.instances[1].url, url===first?second:first);
  }
});

test('a stalled first segment triggers one backup attempt unless playback has started',async()=>{
  for(const playing of [true,false]) {
    const p=player([720]);
    await p.start();
    if(playing) p.events.get('playing')();
    p.advance(12000);
    assert.equal(p.instances.length,playing?1:2);
  }
});

test('a partial transport packet is never decoded and the next segment uses the working relay',()=>{
  const paths=[], received=[];
  const sizes=[189,376,188,189,189];
  class Loader {
    load(context, config, callbacks) {
      paths.push(context.url.split('?')[0]);
      const data = new Uint8Array(sizes.shift());
      data[0]=0x47;
      callbacks.onProgress?.({},context,data.buffer);
      callbacks.onSuccess({data:data.buffer},{},context,{});
    }
    destroy() {}
  }
  const create = runInNewContext(playback+'\nechoFragmentLoader', {Hls:{DefaultConfig:{loader:Loader}}, URL});
  const Fragment = create(second);
  for(let i=1;i<=3;i++) {
    const url=second+'?url='+encodeURIComponent('http://media.example.test/'+i+'.ts');
    new Fragment({}).load({url},{},{
      onProgress:(_stats,_ctx,data)=>received.push(data.byteLength),
      onSuccess:response=>received.push(response.data.byteLength),
      onError:error=>received.push(error.code)
    });
  }
  assert.deepEqual(paths,[second,first,first,first,second]);
  assert.deepEqual(received,[376,376,188,188,502]);
});
