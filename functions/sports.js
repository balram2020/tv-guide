// Programme metadata only. A listing can name a station in the catalogue,
// never a playback URL, request header, or third-party player.
const HOUR = 3600000;
const fixturesURL = "https://raw.githubusercontent.com/darkbyteprojects/iptv_png/main/provider_3/live_events.json";
const epgURL = "https://mitthu786.github.io/tvepg/jiotv/epg.xml.gz";
const stations = new Map([
  ["204",184], ["162",700151], ["514",700151], ["3511",700152], ["523",700152],
  ["892",665], ["3512",665], ["524",665], ["155",700153], ["3515",700153],
  ["525",700153], ["1998",700136], ["3243",520]
]);
const names = new Map([["WILLOW",301236],["SKY CRICKET",300983],["PTV SPORTS HD",300887],["A SPORTS HD",300038]]);
const usa = new Map([["ESPN",31541],["ESPN2",31539],["ESPN 2",31539],["ESPNU",31543],["FS1",31609],
  ["FOX SPORTS 1",31609],["NBA TV",31904],["TENNIS CHANNEL",32274],["GOLF CHANNEL",30400]]);
const sports = [
  ["Cricket",/\b(?:cricket|t20i?|odi|ipl|big bash|ranji trophy|the ashes|bbl|wpl)\b/i],
  ["Tennis",/\b(?:tennis|wimbledon|atp|wta|davis cup|united cup)\b/i],
  ["American football",/\b(nfl|american football)\b/i],
  ["Football",/\b(?:football|soccer|uefa|premier league|laliga|la liga|fifa|bundesliga|serie a|fa cup|champions league)\b/i],
  ["Badminton",/\b(badminton|bwf)\b/i], ["Hockey",/\bhockey\b/i],
  ["Basketball",/\b(nba|basketball|fiba)\b/i], ["Kabaddi",/\bkabaddi\b/i],
  ["Combat sports",/\b(ufc|mma|boxing|wrestling|wwe)\b/i], ["Golf",/\bgolf\b/i],
  ["Motorsport",/\b(formula (?:one|1)|motogp|motorsport|nascar)\b/i],["Pickleball",/\bpickleball\b/i]
];
const clean = s => typeof s === "string" && !/[<>@]|https?:|www\./i.test(s) ? s.replace(/\s+/g," ").trim().slice(0,112) : "";
const recorded = /\b(highlights?|classics?|review|preview|repeat|replay|re-?run|recap|countdown|archive|best of|rewind|magazine|flashback|roundup|news)\b/i;
const sportOf = s => sports.find(([,re]) => re.test(s))?.[0];
function timeOf(s) {
  const parts = /^(\d{4})\/?(\d\d)\/?(\d\d) ?(\d\d):?(\d\d):?(\d\d) ([+-])(\d\d)(\d\d)$/.exec(s);
  if (!parts) return NaN;
  const [,y,m,d,h,min,sec,sign,zh,zm]=parts;
  if (m<1 || m>12 || d<1 || d>31 || h>23 || min>59 || sec>59 || zh>14 || zm>59) return NaN;
  const t = Date.UTC(+y,m-1,+d,+h,+min,+sec);
  if (new Date(t).getUTCDate()!==+d) return NaN;
  return t - (sign==="+" ? 1 : -1) * (zh*60 + Number(zm))*60000;
}
function relevant(start,end,now) {
  return start<end && end>now && start<now+24*HOUR && end-start<=16*HOUR;
}
export function fixtures(events,now) {
  if (!Array.isArray(events)) throw Error("Unavailable fixtures");
  const rows=[];
  for (const e of events.slice(0,200)) {
    const info=e?.eventInfo;
    if (!info || String(e.publish)!=="1" || e.geo!=="ALL" || !Array.isArray(e.formats)) continue;
    const start=timeOf(info.startTime), end=timeOf(info.endTime);
    const sport=sportOf(info.eventName), title=clean(e.title);
    if (!sport || !title || recorded.test(title) || !relevant(start,end,now)) continue;
    const seen=new Set();
    for (const f of e.formats.slice(0,25)) {
      if (f?.geo!=="ALL") continue;
      const label=clean(f.title).toUpperCase().replace(/\s*-\s*(?:AQ|ALT|HQ|LQ)$/,"");
      const id=names.get(label);
      if (!id || seen.has(id) || (sport!=="Cricket" && [301236,300983].includes(id))) continue;
      seen.add(id);
      rows.push({id,sport,title,start,end,kind:"fixture"});
    }
  }
  return rows;
}
export function scoreboard(data,sport,now) {
  if (!Array.isArray(data?.events)) throw Error("Scoreboard unavailable");
  const rows=[];
  for (const e of data.events.slice(0,150)) {
    const title=clean(e?.name), start=Date.parse(e?.date), state=e?.status?.type?.state;
    if (!title || !Number.isFinite(start) || start>now+24*HOUR || start<now-12*HOUR ||
        !["in","pre"].includes(state) || (state==="pre" && start<=now) || e.status.type.completed) continue;
    for (const b of e.competitions?.[0]?.broadcasts || []) {
      if (b.market && b.market!=="national") continue;
      for (const name of b.names || []) {
        const id=usa.get(clean(name).toUpperCase());
        if (id) rows.push({id,sport,title,start,end:state==="in"?now+180000:start,kind:state==="in"?"live":"upcoming"});
      }
    }
  }
  return rows;
}
function field(xml,key) {
  return (xml.match(new RegExp("<"+key+"(?: [^>]*)?>([^<]{1,512})</"+key+">"))?.[1] || "")
    .replace(/&amp;/g,"&").replace(/&apos;|&#39;/g,"'").replace(/&quot;/g,'"');
}
export function programmes(xml,now) {
  const rows=[];
  // Read only programmes for the explicitly mapped TV listings. The XML
  // includes unrelated channels, artwork and catch-up metadata.
  const ids=[...stations.keys()].join("|");
  const pattern=new RegExp('<programme start="([^"]{1,24})" stop="([^"]{1,24})" channel="('+ids+')"[^>]*>([\\s\\S]*?)</programme>',"g");
  for (const [,from,to,key,body] of xml.matchAll(pattern)) {
    const start=timeOf(from),end=timeOf(to);
    if (!relevant(start,end,now)) continue;
    const title=clean(field(body,"title")),category=field(body,"category");
    if (!title || recorded.test(title) || /non-event/i.test(category)) continue;
    const sport=sportOf(title);
    if (!sport || (!/sports event/i.test(category) && !/\blive\b/i.test(title))) continue;
    const live=/\blive\b/i.test(title) || /<live\s*\/>/.test(body);
    rows.push({id:stations.get(key),sport,title,start,end,kind:live?"fixture":"programme"});
  }
  return rows;
}
async function read(url,signal,limit,gzip=false) {
  const res=await fetch(url,{signal,redirect:"manual"});
  if (!res.ok || !res.body) throw Error("Listings unavailable");
  const input=gzip ? res.body.pipeThrough(new DecompressionStream("gzip")) : res.body;
  const reader=input.getReader(), decoder=new TextDecoder();
  let total=0, text="";
  for (;;) {
    const {value,done}=await reader.read();
    if (done) return text+decoder.decode();
    total+=value.byteLength;
    if (total>limit) {await reader.cancel();throw Error("Listings too large");}
    text+=decoder.decode(value,{stream:true});
  }
}
export async function listings(feed,now,signal) {
  if (feed==="india") return programmes(await read(epgURL,signal,24000000,true),now);
  if (feed==="fixtures") return fixtures(JSON.parse(await read(fixturesURL,signal,500000)),now);
  const leagues=[["soccer/all","Football"],["basketball/nba","Basketball"],["football/nfl","American football"],["baseball/mlb","Baseball"],["hockey/nhl","Hockey"]];
  const parts=await Promise.allSettled(leagues.map(async ([league,sport])=>{
    const day=new Date(now).toISOString().slice(0,10).replaceAll("-","");
    const text=await read("https://site.api.espn.com/apis/site/v2/sports/"+league+"/scoreboard?dates="+day,signal,2500000);
    return scoreboard(JSON.parse(text),sport,now);
  }));
  if (!parts.some(p=>p.status==="fulfilled")) throw Error("No scores");
  return parts.flatMap(p=>p.status==="fulfilled"?p.value:[]);
}
async function scheduleResponse({request,waitUntil}) {
  const url=new URL(request.url), feed=url.searchParams.get("feed");
  if (!["fixtures","india","global"].includes(feed)) return new Response("Unknown schedule",{status:400});
  url.search="?feed="+feed;
  const cache=caches.default,hit=await cache.match(url.href);
  if (hit) return hit;
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000);
  try {
    const rows=await listings(feed,Date.now(),controller.signal);
    const ttl=feed==="india"?1800:feed==="fixtures"?180:75;
    const response=Response.json(rows.slice(0,500),{headers:{"Cache-Control":"public, max-age="+ttl}});
    waitUntil(cache.put(url.href,response.clone()));
    return response;
  } catch {
    return Response.json([],{status:503,headers:{"Cache-Control":"no-store"}});
  } finally {clearTimeout(timer);}
}

export async function onRequestGet(context) {
  // Add the fixed origin after cache lookup, including for existing cache entries.
  const response = await scheduleResponse(context);
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin","https://balram2020.github.io");
  return new Response(response.body,{status:response.status,headers});
}
