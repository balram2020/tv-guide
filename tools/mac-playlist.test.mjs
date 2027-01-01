import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const stations=runInNewContext(readFileSync(new URL('../channels_data.js',import.meta.url),'utf8')+';INDIA_CHANNELS');
test('Mac handoff is limited to the unchanged, built-in Animal Planet source',()=>{
  const context={INDIA_CHANNELS:stations,navigator:{userAgent:'Macintosh Version/27 Safari/605'}};
  const code=html.slice(html.indexOf('function animalPlaylist('),html.indexOf('function openVLC('));
  const {animalPlaylist,vlcLabel}=runInNewContext(code+'({animalPlaylist,vlcLabel})',context);
  const original=stations.find(c=>c.id===700169);
  assert.equal(vlcLabel(original),'Save for VLC');
  assert.ok(animalPlaylist(original).endsWith(original.url+'\n'));
  for(const change of [{id:604},{imported:true},{ua:'custom'},{referer:'custom'},{url:'https://example.test/test.m3u8'}]){
    assert.equal(animalPlaylist({...original,...change}),'');
  }
  context.navigator.userAgent='Android TV';
  assert.equal(animalPlaylist(original),'');
});
test('Safari TV keeps the original as a selectable backup',()=>{
  const station=stations.find(c=>c.id===604);
  assert.equal(station.servers.length,2);
  assert.ok(station.servers[0].url===station.url && station.servers[0].proxy);
  assert.ok(station.servers[1].ua && station.servers[0].url!==station.servers[1].url);
});
