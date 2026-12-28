import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const playback = html.slice(html.indexOf('const qualityKey'), html.indexOf('// ── DESKTOP PLAYER'));
const first = 'https://tv-guide-2rm.pages.dev/proxy/';
const second = 'https://tvguide-live.pages.dev/proxy/';

function player(heights, base = first, {mode="echo", region="global", direct=false,
    imported=false, override=false, mirrors=false, preference=null}={}) {
  const isTheater = mode !== 'desktop';
  const events = new Map(), timers = new Map(), instances = [], errors = [];
  const vid = {
    dataset:{}, videoHeight:heights.at(-1), currentTime:5, readyState:2,
    addEventListener:(k,v) => events.set(k,v), removeEventListener:k => events.delete(k)
  };
  const select = {replaceChildren(...items) {this.options = items;}, blur(){}};
  const control = {}, status = {};
  const elements = isTheater ? {echoQuality:select, echoQualityControl:control, echoResolution:status} :
    {pQuality:select, pQualityControl:control, pResolution:status};
  const catalog = {id:region==='in'?42:301236, localProxy:mode==='echo' && region!=='in', url:'https://example.test/live.m3u8'};
  if (mirrors) catalog.servers = [catalog.url,'https://example.test/alternate.m3u8'].map(url=>({url}));
  const ch = {...catalog,imported};
  if (override) ch.url = 'https://example.test/private.m3u8';
  let saved = preference, retries = 0, timerId = 0;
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
    loadSource(url) { this.target = url; this.url = url.split('?')[0]; }
    attachMedia() {}
    on(name, fn) {(this.listeners[name] ||= []).push(fn);}
    emit(name, data) {for (const fn of this.listeners[name] || []) fn(name,data);}
    destroy() {this.emit('destroy');}
  }
  const ctx = {
    URL, Hls, window:{Hls,location:{protocol:'https:'}}, HLS_CONFIG:{}, isEchoMode:mode==='echo', echoHls:null, hls:null,
    INDIA_CHANNELS:region==='in'?[catalog]:[], GLOBAL_CHANNELS:region==='in'?[]:[catalog],
    shouldProxyInitially:()=>!direct, isProxyUrl:()=>false,
    currentChannel:ch, streamRequestCounter:0, sourcesOf:c=>c.servers || [c], syncServer(){},
    SPORTZX_PROXY:{detect:async()=>base,current:()=>base},
    buildPlaybackUrl:(_c,url,forced,route)=>forced ? (route||base)+'?url='+encodeURIComponent(url) : url,
    showToast(){}, setDot(){}, resetOverlayTimer(){}, retry(){retries++;},
    document:{getElementById:key=>elements[key]}, localStorage:{getItem:()=>saved,setItem:(_k,v)=>{saved=v;}},
    Option:class {constructor(label,value) {Object.assign(this,{label,value});}},
    setTimeout:(fn,ms)=>{timers.set(++timerId,{fn,ms});return timerId;}, clearTimeout:id=>timers.delete(id)
  };
  const api = runInNewContext(playback+'\n({attachHlsStream,playbackOptions})',ctx);
  return {
    vid,select,control,status,timers,instances,errors,events, options:api.playbackOptions,
    get retries(){return retries;},
    async start() {
      api.attachHlsStream({ch,vid,isTheater,serverIndex:0,onParsed(){},onFatalUI:title=>errors.push(title)});
      await new Promise(r=>setImmediate(r));
      const active = isTheater ? ctx.echoHls : ctx.hls;
      active.emit('parsed',{levels:heights.map(height=>({height}))});
      return active;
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
  const create = runInNewContext(playback+'\nfragmentLoader', {Hls:{DefaultConfig:{loader:Loader}}, URL});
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

for (const mode of ['desktop','phone','echo']) {
  for (const region of ['in','global']) {
    test(mode+' '+region+' applies quality, downshifts and recovers on another relay',async()=>{
      const p=player([360,480,720,1080],first,{mode,region});
      const inst=await p.start();
      assert.equal(p.control.hidden,false);
      p.choose('720');
      assert.equal(inst.autoLevelCapping,2);
      inst.emit('error',{details:'bufferStalledError'});
      assert.equal(inst.autoLevelCapping,1);
      p.advance(6000);
      assert.deepEqual(p.instances.map(i=>i.url),[first,second]);
      assert.ok(p.control.hidden);
    });
  }
}

test('custom, imported and locally overridden sources reconnect in place on a prolonged stall',async()=>{
  for (const [url,options] of [[first,{imported:true}],[second,{override:true}],['https://custom.example/proxy/',{}],[first,{direct:true,imported:true}]]) {
    const p=player([360,720],url,{mode:'desktop', ...options});
    const inst=await p.start();
    inst.emit('error',{details:'bufferStalledError'});
    p.advance(6000);
    assert.equal(p.instances.length,2);
    assert.equal(p.instances[1].target,inst.target);
  }
});

test('a stalled direct stream can advance to its next configured source', async()=>{
  const p=player([480],first,{mode:'phone',direct:true,mirrors:true});
  const inst=await p.start();
  inst.emit('error',{details:'bufferStalledError'});
  p.advance(6000);
  assert.equal(p.instances[1].target,'https://example.test/alternate.m3u8');
});

test('saved quality limits adapt to another ladder without inventing unsupported levels', async()=>{
  for(const [preference,heights,cap] of [['720',[240,480,1080],1],['360',[480,720],0],['low',[240,720],0],['720',[360,480],-1],['360',[1080],-1]]) {
    const p=player(heights,first,{preference,mode:'desktop'});
    assert.equal((await p.start()).autoLevelCapping,cap);
  }
});

test('native playback identifies browser-managed quality',()=>{
  const control={},status={},select={replaceChildren(item){this.item=item;}},vid={videoHeight:720};
  const show=runInNewContext(playback+'\nshowNativeQuality',{
    document:{getElementById:key=>({pQuality:select,pQualityControl:control,pResolution:status})[key]},
    Option:class {constructor(label){this.label=label;}}
  });
  show(vid,false);
  vid.onresize();
  assert.equal(select.disabled,true);
  assert.equal(select.item.label,'Auto (browser)');
  assert.equal(status.textContent,'720p');
});

test('a direct catalog stream can use a detected guide relay after a prolonged stall', async()=>{
  const p=player([360,720],first,{mode:'desktop',direct:true});
  const inst=await p.start();
  inst.emit('error',{details:'bufferStalledError'});
  p.advance(6000);
  assert.equal(p.instances[1].url,first);
  assert.equal(new URL(p.instances[1].target).searchParams.get('url'),inst.target);
});

test('unrouted, encrypted or partial segments never move to another relay',()=>{
  const requests=[];
  class Loader {
    load(ctx,_cfg,callbacks){
      requests.push(ctx.url);
      callbacks.onSuccess({data:new Uint8Array([0x47]).buffer},{},ctx,{});
    }
    destroy(){}
  }
  const create=runInNewContext(playback+'\nfragmentLoader',{Hls:{DefaultConfig:{loader:Loader}},URL});
  const privateUrl='https://private.example.test/video.ts';
  const relayed=first+'?url='+encodeURIComponent('https://example.test/video.ts');
  const callbacks={onSuccess(){},onError(){}};
  const Fragment=create(first);
  for(const ctx of [{url:privateUrl},{url:relayed,rangeEnd:48},{url:relayed,part:{}},{url:relayed,frag:{encrypted:true}}]){
    new Fragment({}).load(ctx,{},callbacks);
  }
  assert.deepEqual(requests,[privateUrl,privateUrl,relayed,relayed,relayed]);
});
