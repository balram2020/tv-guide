import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const script=readFileSync(new URL('../functions/sports.js',import.meta.url),'utf8');
const {fixtures,programmes,scoreboard}=runInNewContext(script.replace(/^export /gm,'')+'\n({fixtures,programmes,scoreboard})');
const part=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)));
const group=runInNewContext(part('function fixtureKey(','function broadcastTime(')+part('function eventGroups(','function stopSportEvents(')+'eventGroups');
const now=Date.UTC(2027,0,1,9);
const catalog=runInNewContext(readFileSync(new URL('../channels_data.js',import.meta.url),'utf8')+';[...INDIA_CHANNELS,...GLOBAL_CHANNELS]');
const game={publish:1,geo:'ALL',title:'Red vs Blue',eventInfo:{eventName:'Cricket',startTime:'2027/01/01 08:00:00 +0000',endTime:'2027/01/01 11:00:00 +0000'},
  formats:['WILLOW - AQ','WILLOW - ALT','SKY CRICKET - AQ','UNKNOWN'].map(title=>({title,geo:'ALL',link:'https://invalid.example/unused'}))};

test('the first view uses events in the remembered region and keeps explicit shortcuts',()=>{
  const startup=part('function showInitialGuide()', 'if (isAuthed)');
  for (const currentRegion of ['in','global']) {
    const calls=[];
    runInNewContext(startup+'showInitialGuide()',{currentRegion,URLSearchParams,location:{hostname:'guide.example',search:''},switchRegion:(...args)=>calls.push(args)});
    assert.deepEqual(calls,[[currentRegion,'events']]);
  }
  assert.equal((html.match(/label:"Live Sporting Events"/g)||[]).length,2);
});

test('Home clears any search and reopens live events in the current region',()=>{
  const handler=html.match(/<button class="wordmark" onclick="([^"]+)"/)[1];
  const box={value:'news'};
  const calls=[];
  runInNewContext(handler,{
    document:{getElementById:id=>{assert.equal(id,'searchBox');return box;}},
    selCat:cat=>calls.push([cat,box.value])
  });
  assert.deepEqual(calls,[['events','']]);
});

test('fixture names map to actual channels and never supply playback settings',()=>{
  const rows=fixtures([game],now);
  assert.deepEqual(Array.from(rows,x=>x.id),[301236,300983]);
  const matches=group(catalog,rows,now);
  assert.equal(matches.length,1);
  assert.equal(matches[0].stations.length,2);
  assert.equal(matches[0].live,true);
  assert.ok(matches[0].stations.every(c=>catalog.includes(c)));
  assert.ok(!JSON.stringify(rows).includes('invalid.example'));
  assert.equal(group(catalog,rows,now+2*3600000).length,0);
  assert.equal(group(catalog,rows,now-2*3600000)[0].upcoming,true);
  assert.equal(group(catalog.map(c=>({...c,imported:true})),rows,now).length,0);
  assert.equal(group([],rows,now).length,0);
});

test('unpublished, expired, restricted, malformed, and replay listings are ignored',()=>{
  for (const fields of [{publish:0},{geo:'GB'},{title:'Red vs Blue Highlights'},{title:'<img src=x>'},
    {formats:[{title:'WILLOW',geo:'US'}]},{eventInfo:{...game.eventInfo,endTime:'2027/01/01 08:01:00 +0000'}},
    {eventInfo:{...game.eventInfo,startTime:'2027/02/30 08:00:00 +0000'}},{formats:[{geo:'ALL',title:'HD SERVER'}]}]) {
    assert.equal(fixtures([{...game,...fields}],now).length,0);
  }
});

test('India TV schedules use time zones and distinguish coverage from confirmed live events',()=>{
  const entry=(id,title,category='Sports event')=>`<programme start="20270101140000 +0530" stop="20270101153000 +0530" channel="${id}"><title>${title}</title><category>${category}</category></programme>`;
  const xml=entry(3515,'United Cup Tennis')+entry(525,'United Cup Tennis')+entry(204,'Football Highlights')+
    entry(9999,'Cricket')+entry(524,'Cricket','Sports non-event')+entry(3511,'Live UEFA Champions League Soccer');
  const events=group(catalog,programmes(xml,now),now);
  assert.equal(events.length,2);
  assert.equal(events[0].sport,'Football');
  assert.equal(events[0].stations[0].id,700152);
  assert.equal(events[1].sport,'Tennis');
  assert.equal(events[1].live,false);
  assert.equal(events[1].stations[0].id,700153);
  assert.equal(events[1].stations.length,1);
  assert.equal(programmes(xml,now+3600000).length,0);
});

test('broadcasts require a named network and a current game status',()=>{
  const g={name:'Away at Home',date:new Date(now-1000).toISOString(),status:{type:{state:'in'}},
    competitions:[{broadcasts:[{market:'national',names:['ESPN2','unlisted']},{market:'local',names:['ESPN']}]}]};
  const scores=()=>scoreboard({events:[g]},'Football',now);
  assert.deepEqual(Array.from(scores(),c=>c.id),[31539]);
  assert.equal(group(catalog,scores(),now+180000).length,0);
  g.status.type.state='post';
  assert.equal(scores().length,0);
  g.status.type.state='pre';
  g.date=new Date(now+1000).toISOString();
  assert.equal(group(catalog,scores(),now)[0].upcoming,true);
  assert.equal(group(catalog,scores(),now+1001).length,0);
});

test('schedule fetch uses the Pages redirect mode and rejects redirect responses',async()=>{
  let mode;
  const read=runInNewContext(script.replace(/^export /gm,'')+'\nread',{
    TextDecoder,fetch:async (_,options)=>{
      mode=options.redirect;
      return new Response('redirect',{status:302});
    }
  });
  await assert.rejects(read('https://example.test/',new AbortController().signal,100),/unavailable/);
  assert.equal(mode,'manual');
});

test('only the GitHub Pages mirror uses the hosted sports service',()=>{
  const code=part('function sportsScheduleUrl(', 'async function refreshSportEvents(');
  for (const hostname of ['balram2020.github.io','tv-guide-2rm.pages.dev','127.0.0.1','balram2020.github.io.example']) {
    const url=runInNewContext(code+'sportsScheduleUrl',{location:{hostname}});
    const origin=hostname==='balram2020.github.io'?'https://tv-guide-2rm.pages.dev':'';
    for (const feed of ['india','global','fixtures']) assert.equal(url(feed),origin+'/sports?feed='+feed);
  }
});

test('cached and fresh schedules allow the GitHub Pages site without credentials',async()=>{
  const source=script.replace(/^export /gm,'');
  const cached=Response.json([],{headers:{'Cache-Control':'public, max-age=75'}});
  const writes=[];
  const caches={default:{match:async url=>url.endsWith('=global')?cached:null,put:async (_,r)=>writes.push(r)}};
  const get=runInNewContext(source+'\nlistings=async()=>[];onRequestGet',{
    caches,URL,Response,Headers,AbortController,setTimeout,clearTimeout
  });
  for (const [feed,status] of [['global',200],['fixtures',200],['unknown',400]]) {
    const result=await get({request:new Request('https://guide.example/sports?feed='+feed,{
      headers:{Origin:'https://other.example'}
    }),waitUntil:()=>{}});
    assert.equal(result.status,status);
    assert.equal(result.headers.get('Access-Control-Allow-Origin'),'https://balram2020.github.io');
    assert.equal(result.headers.has('Access-Control-Allow-Credentials'),false);
    if (status===200) {
      assert.deepEqual(await result.json(),[]);
      assert.match(result.headers.get('Cache-Control'),/max-age=/);
    }
  }
  assert.equal(writes.length,1);
});
