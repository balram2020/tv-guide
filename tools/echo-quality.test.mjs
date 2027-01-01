import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const playback = html.slice(html.indexOf('const qualityKey'), html.indexOf('// ── DESKTOP PLAYER'));
const first = 'https://tv-guide-2rm.pages.dev/proxy/';
const second = 'https://tvguide-live.pages.dev/proxy/';

function player(heights, base = first, {mode="echo", region="global", direct=false,
    imported=false, override=false, mirrors=false, preference=null, id, safari=false, native=true}={}) {
  const isTheater = mode !== 'desktop' && mode !== 'silk';
  const events = new Map(), timers = new Map(), instances = [], errors = [];
  const vid = {
    canPlayType:type=>native && type==='application/vnd.apple.mpegurl' ? 'maybe' : '',
    dataset:{}, videoHeight:heights.at(-1), currentTime:5, readyState:2,
    addEventListener:(k,v) => events.set(k,v), removeEventListener:k => events.delete(k)
  };
  const select = {replaceChildren(...items) {this.options = items;}, blur(){}};
  const control = {}, status = {};
  const elements = isTheater ? {echoQuality:select, echoQualityControl:control, echoResolution:status} :
    {pQuality:select, pQualityControl:control, pResolution:status};
  const catalog = {id:id ?? (region==='in'?42:301236), localProxy:region!=='in' && !direct, url:'https://example.test/live.m3u8'};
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
    URL, Hls, CRICKET_IDS:[301236,301237,300983],
    window:{Hls,innerWidth:mode==='phone'?390:1129,location:{protocol:'https:'},navigator:safari ?
      {vendor:'Apple Computer, Inc.',userAgent:'Macintosh Version/27.3 Safari/605.1.15'} :
      {vendor:'Google Inc.',userAgent:mode==='silk'?'Silk/123':'Chrome/159 Safari/537.36'}}, HLS_CONFIG:{}, isEchoMode:mode==='echo', echoHls:null, hls:null,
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
      active?.emit('parsed',{levels:heights.map(height=>({height}))});
      return active;
    },
    choose(value) {select.value=value;select.onchange();},
    advance(ms) {
      for(const [id,t] of [...timers]) if(t.ms===ms && timers.has(id)) {timers.delete(id);t.fn();}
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

test('Discovery starts inside its four-segment window and keeps a stalled relay from discarding the buffer', async () => {
  for (const id of [700169, 700170, 700171, 700172, 700173, 700174, 700175]) {
    for (const [mode, preference] of [['desktop', 'auto'], ['echo', 'buffer']]) {
      const p = player([576], first, {region:'in', id, mode, preference});
      const inst = await p.start();
      const {liveSyncDurationCount, liveSyncOnStallIncrease, startOnSegmentBoundary} = inst.config;
      assert.equal(liveSyncDurationCount, preference === 'buffer' ? 2 : 1.5);
      assert.equal(liveSyncOnStallIncrease, 0);
      assert.equal(startOnSegmentBoundary, true);
      p.events.get('playing')();
      inst.emit('error', {type:'networkError', details:'fragLoadError', response:{code:404}, fatal:false});
      inst.emit('error', {type:'networkError', details:'fragLoadError', response:{code:503}, fatal:false});
      inst.emit('error', {details:'bufferStalledError'});
      p.advance(6000);
      assert.equal(p.instances.length, 1);
      p.events.get('playing')();
      p.advance(12000);
      assert.equal(p.instances.length, 1);
      inst.destroy();
      assert.equal(p.timers.size, 0);
    }
  }
});

test('Discovery retries a partially stalled segment within one target duration', async () => {
  const p = player([576], first, {region:'in', id:700172});
  const inst = await p.start();
  const paths = [];
  inst.constructor.DefaultConfig = {loader:class {
    stats = {loaded:0};
    load(context) {paths.push(context.url.split('?')[0]);}
    destroy() {}
  }};
  const loader = new inst.config.fLoader({});
  const url = first + '?url=' + encodeURIComponent('https://example.org/segment.ts');
  loader.load({url}, {}, {});
  loader.stats.loaded = 188;
  p.advance(3000);
  assert.deepEqual(paths, [first]);
  p.advance(3000);
  p.advance(3000);
  assert.deepEqual(paths, [first, second]);
  loader.destroy();
  inst.destroy();
  assert.equal(p.timers.size, 0);
});

test('Discovery settings stay off unrelated, imported and overridden sources', async () => {
  for (const options of [{id:700168}, {id:700172, imported:true}, {id:700171, override:true}]) {
    const p = player([576], first, {region:'in', ...options});
    const inst = await p.start();
    assert.equal(inst.config.liveSyncDurationCount, 3);
    assert.equal(inst.config.liveSyncOnStallIncrease, 3);
    // All catalogue channels now start on a segment boundary in theater mode.
    assert.equal(inst.config.startOnSegmentBoundary, options.imported || options.override ? undefined : true);
    inst.destroy();
  }
});

test('Echo cricket starts on a segment boundary and keeps playing through short stalls',async()=>{
  const p=player([720]);
  const original=await p.start();
  assert.equal(original.config.startOnSegmentBoundary,true);
  assert.ok(original.config.maxBufferLength > p.options(true).maxBufferLength);
  for (const details of ['fragLoadError','fragLoadTimeOut','levelLoadError']) {
    original.emit('error',{type:'networkError',details,response:{code:503},fatal:false});
  }
  original.emit('error',{details:'bufferStalledError'});
  p.advance(6000);
  assert.equal(p.instances.length,1);
  p.events.get('playing')();
  p.advance(12000);
  assert.equal(p.instances.length,1);
  original.emit('error',{details:'bufferStalledError'});
  p.vid.currentTime += 2;
  p.advance(12000);
  assert.equal(p.instances.length,1);
  original.emit('error',{details:'bufferStalledError'});
  p.advance(12000);
  assert.deepEqual(p.instances.map(i=>i.url),[first,second]);
  const backup=p.instances[1];
  p.events.get('playing')();
  p.events.get('waiting')();
  p.advance(60000);
  backup.emit('error',{details:'bufferStalledError'});
  p.advance(12000);
  assert.equal(p.instances.length,2);
  p.events.get('playing')();
  p.advance(60000);
  backup.emit('error',{details:'bufferStalledError'});
  p.advance(12000);
  assert.deepEqual(p.instances.map(i=>i.url),[first,second,first]);
  p.instances.at(-1).destroy();
  assert.equal(p.timers.size,0);
  assert.equal(p.events.size,0);
});

test('Silk gets the full first segment even without the Echo layout, desktop keeps its startup settings',async()=>{
  for (const mode of ['silk','desktop']) {
    const p=player([720],first,{mode});
    const {config}=await p.start();
    assert.equal(!!config.startOnSegmentBoundary,mode==='silk');
  }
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

for (const mode of ['desktop','phone','echo','tv']) {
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
      assert.equal(p.instances.length,1);
      p.advance(12000);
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
    p.advance(12000);
    assert.equal(p.instances.length,2);
    assert.equal(p.instances[1].target,inst.target);
  }
});

test('a stalled direct stream can advance to its next configured source', async()=>{
  const p=player([480],first,{mode:'phone',direct:true,mirrors:true});
  const inst=await p.start();
  inst.emit('error',{details:'bufferStalledError'});
  p.advance(12000);
  assert.equal(p.instances[1].target,'https://example.test/alternate.m3u8');
});

test('saved quality limits adapt to another ladder without inventing unsupported levels', async()=>{
  for(const [preference,heights,cap] of [['720',[240,480,1080],1],['360',[480,720],0],['low',[240,720],0],['720',[360,480],-1],['360',[1080],-1]]) {
    const p=player(heights,first,{preference,mode:'desktop'});
    assert.equal((await p.start()).autoLevelCapping,cap);
  }
});

test('Safari uses native HLS for Animal Planet India and Safari TV on the selected guide route', async()=>{
  for (const id of [700169,604]) {
    for (const mode of ['desktop','theater']) {
      const p=player([576],first,{id,mode,region:'in',safari:true});
      await p.start();
      assert.equal(p.instances.length,0);
      assert.equal(p.vid.src,first+'?url='+encodeURIComponent('https://example.test/live.m3u8'));
      assert.equal(p.select.disabled,true);
      assert.equal(p.select.options[0].label,'Auto (browser)');
      assert.deepEqual(p.errors,[]);
    }
  }
});

test('Safari native preference stays off other browsers, feeds, and unsupported players', async()=>{
  for (const args of [{safari:false},{native:false},{imported:true},{override:true},{id:700170}]) {
    const p=player([576],first,{id:700169,mode:'desktop',region:'in',safari:true,...args});
    const inst=await p.start();
    assert.equal(p.instances.length,1);
    assert.ok(inst);
    assert.equal(p.vid.src,undefined);
    inst.destroy();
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
  p.advance(12000);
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
  const create=runInNewContext(playback+'\nfragmentLoader',{Hls:{DefaultConfig:{loader:Loader}},URL,setTimeout,clearTimeout});
  const privateUrl='https://private.example.test/video.ts';
  const relayed=first+'?url='+encodeURIComponent('https://example.test/video.ts');
  const callbacks={onSuccess(){},onError(){}};
  const Fragment=create(first);
  for(const ctx of [{url:privateUrl},{url:relayed,rangeEnd:48},{url:relayed,part:{}},{url:relayed,frag:{encrypted:true}}]){
    new Fragment({}).load(ctx,{},callbacks);
  }
  assert.deepEqual(requests,[privateUrl,privateUrl,relayed,relayed,relayed]);
});

test('a dropped cricket fragment gets one alternate request with fresh stats and no partial output',()=>{
  for (const issue of [0,408,503,'timeout','short','both',401,403,404]) {
    const paths=[], received=[];
    class Loader {
      stats={};
      load(ctx, config, cb) {
        paths.push(ctx.url.split('?')[0]);
        if (paths.length===1 || issue==='both') {
          if (issue==='timeout') return cb.onTimeout(this.stats,ctx,{});
          if (issue!=='short') return cb.onError({code:issue==='both'?502:issue},ctx,{},this.stats);
        }
        const data=new Uint8Array(paths.length===1?188:376);
        data[0]=0x47;
        this.stats.loaded=data.length;
        cb.onProgress?.(this.stats,ctx,data.buffer);
        cb.onSuccess({data:data.buffer},this.stats,ctx,{status:200,getResponseHeader:()=> '376'});
      }
      destroy() {}
    }
    const create=runInNewContext(playback+'\nfragmentLoader',{Hls:{DefaultConfig:{loader:Loader}},URL,setTimeout,clearTimeout});
    const Fragment=create(first,true);
    const loader=new Fragment({});
    const url=first+'?url='+encodeURIComponent('https://media.example.test/seg.ts');
    const frag={stats:loader.stats};
    loader.load({url,frag},{},{
      onProgress:(_stats,_ctx,data)=>received.push(data.byteLength),
      onSuccess:(_response,stats)=>received.push(stats.loaded),
      onError:error=>received.push(error.code),
      onTimeout:()=>assert.fail('timeout should get one retry')
    });
    const denied=[401,403,404].includes(issue);
    assert.deepEqual(paths,denied?[first]:[first,second]);
    assert.deepEqual(received,denied?[issue]:issue==='both'?[502]:[376,376]);
    assert.equal(frag.stats,loader.stats);
  }
});

test('cricket retries an idle transfer, keeps a progressing one, and cancels the check on teardown',()=>{
  const pending = new Map(), paths = [];
  let seq = 0;
  class Loader {
    stats={loaded:0};
    load(ctx){ paths.push(ctx.url.split('?')[0]); }
    destroy(){}
    abort(){}
  }
  const create=runInNewContext(playback+'\nfragmentLoader',{
    Hls:{DefaultConfig:{loader:Loader}},URL,
    setTimeout(fn,ms){ assert.equal(ms,5000);pending.set(++seq,fn);return seq; },
    clearTimeout(id){ pending.delete(id); }
  });
  const tick=()=>{
    const [id,fn]=pending.entries().next().value;
    pending.delete(id);
    fn();
  };
  const Fragment=create(first,true);
  const url=first+'?url='+encodeURIComponent('https://media.example.test/seg.ts');
  const loader=new Fragment({});
  loader.load({url},{},{});
  for (const loaded of [300000,500000]) {
    loader.stats.loaded=loaded;
    tick();
    assert.deepEqual(paths,[first]);
  }
  tick();
  assert.deepEqual(paths,[first,second]);
  assert.equal(pending.size,0);
  for (const method of ['abort','destroy']) {
    const next=new Fragment({});
    next.load({url},{},{});
    assert.equal(pending.size,1);
    next[method]();
    assert.equal(pending.size,0);
  }
});

test('Star Sports 2 retries one dropped segment without reloading either playlist', async () => {
  const p=player([1080], first, {mode:'tv', region:'in', id:700155});
  const inst=await p.start();
  assert.equal(inst.config.startOnSegmentBoundary,true);
  const calls=[], results=[];
  inst.constructor.DefaultConfig={loader:class {
    stats={loaded:0};
    load(context, config, callbacks) {
      calls.push(context.url);
      if (calls.length===1) return callbacks.onError({code:503},context,{},this.stats);
      const bytes=new Uint8Array(188);
      bytes[0]=0x47;
      callbacks.onSuccess({data:bytes.buffer},this.stats,context,{status:200});
    }
    destroy() {}
  }};
  for (const track of ['video','audio']) {
    const path='?url='+encodeURIComponent('https://example.test/'+track+'.ts')+'&ua=test';
    new inst.config.fLoader({}).load({url:first+path,frag:{duration:4}},{},{
      onError:()=>assert.fail('the second route returned a complete segment'),
      onSuccess:(_,stats,ctx)=>results.push(ctx.url)
    });
    assert.equal(results.at(-1),second+path);
  }
  assert.deepEqual(calls,[results[0].replace(second,first),...results]);
  assert.equal(p.instances.length,1);
  inst.destroy();
  assert.equal(p.timers.size,0);
});

test('nonfatal playlist and segment errors leave a buffering player intact in both regions', async () => {
  for (const [region,id] of [['in',700155],['global',42]]) {
    const p=player([1080],first,{mode:'tv',region,id});
    const inst=await p.start();
    for (const details of ['fragLoadError','levelLoadError','fragLoadTimeOut','levelLoadTimeOut']) {
      inst.emit('error',{type:'networkError',details,response:{code:503},fatal:false});
    }
    assert.equal(p.instances.length,1);
    p.events.get('playing')();
    inst.emit('error',{details:'bufferStalledError'});
    p.advance(6000);
    assert.equal(p.instances.length,1);
    p.vid.currentTime+=1;
    p.advance(12000);
    assert.equal(p.instances.length,1);
    inst.emit('error',{type:'networkError',details:'fragLoadError',response:{code:503},fatal:true});
    assert.deepEqual(p.instances.map(i=>i.url),[first,second]);
    p.events.get('playing')();
    p.advance(60000);
    p.instances[1].emit('error',{details:'bufferStalledError'});
    p.advance(12000);
    assert.deepEqual(p.instances.map(i=>i.url),[first,second,first]);
    p.instances.at(-1).destroy();
    assert.equal(p.timers.size,0);
    assert.equal(p.events.size,0);
  }
});

test('imported and overridden streams do not retry a failed fragment on a public backup',async()=>{
  for (const options of [{imported:true},{override:true}]) {
    const p=player([1080],first,{mode:'tv',region:'in',id:700155,...options});
    const inst=await p.start();
    const paths=[];
    inst.constructor.DefaultConfig={loader:class {
      load(ctx,cfg,cb) {paths.push(ctx.url);cb.onError({code:503},ctx,{},{});}
      destroy() {}
    }};
    const url=first+'?url='+encodeURIComponent('https://example.test/stream.ts');
    new inst.config.fLoader({}).load({url},{},{onError(){}});
    assert.deepEqual(paths,[url]);
    inst.destroy();
  }
});

test('short segments get one idle retry, while progress keeps the original download alive', async () => {
  const p=player([1080],first,{mode:'tv',region:'in',id:700155});
  const inst=await p.start();
  const routes=[];
  inst.constructor.DefaultConfig={loader:class {
    stats={loaded:0};
    load(ctx) {routes.push(ctx.url.split('?')[0]);}
    destroy() {}
  }};
  const loader=new inst.config.fLoader({});
  loader.load({url:first+'?url='+encodeURIComponent('https://example.test/clip.ts'),frag:{duration:4}}, {}, {});
  loader.stats.loaded=512;
  p.advance(2000);
  assert.deepEqual(routes,[first]);
  p.advance(2000);
  p.advance(2000);
  assert.deepEqual(routes,[first,second]);
  loader.destroy();
  inst.destroy();
  assert.equal(p.timers.size,0);
});

test('Safari only restarts an active Animal Planet stream that has no picture, with a bounded retry',async()=>{
  const options={id:700169,mode:'desktop',region:'in',safari:true};
  const p=player([576],first,options);
  await p.start();
  p.vid.readyState=1;
  p.advance(15000);
  assert.ok(p.vid.src.startsWith(second));
  p.advance(20000);
  assert.ok(p.vid.src.startsWith(first));
  p.vid.pause=()=>{p.vid.paused=true;};
  p.advance(20000);
  assert.equal(p.errors.length,1);
  assert.equal(p.timers.size,0);
  for(const change of [{paused:true,readyState:1},{readyState:4},{dataset:{streamRequestId:''},readyState:1}]) {
    const ready=player([576],first,options);
    await ready.start();
    Object.assign(ready.vid,change);
    ready.advance(15000);
    assert.equal(ready.timers.size,0);
    assert.ok(ready.vid.src.startsWith(first));
  }
});
