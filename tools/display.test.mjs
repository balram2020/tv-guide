import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const part = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
const detect = runInNewContext(part('function detectDisplay(', 'const displayKey') + 'detectDisplay');
const mi = 'Android 10; MiTV-MOOQ0 Build/X; wv Chrome/159 Mobile Safari';
const echo = 'Linux; Android 9; AEORH Silk/138 like Chrome/138';

test('TV identifiers win over Mobile, with a narrow fallback for generic Android WebViews', () => {
  for (const ua of [mi, 'Android TV', 'MiTV_MOOQ0', 'GoogleTV', 'Android; BRAVIA', 'TV Bro', 'AFTMM Silk/110']) {
    assert.equal(detect(ua, 0, false, true), 'tv', ua);
  }
  assert.equal(detect('Android 12; wv Mobile', 0, true, true), 'tv');
  assert.equal(detect('Android 14; Mobile', 5, true, true), 'standard');
  assert.equal(detect('Android 14; Mobile', 0, true, false), 'standard');
  assert.equal(detect('Android tablet', 0, false, true), 'standard');
  assert.equal(detect('X11; Linux', 0, true, true), 'standard');
});

test('Echo Show and Fire tablets are distinct even when both use Silk', () => {
  assert.equal(detect(echo, 5, false, true), 'echo');
  assert.equal(detect('Echo Show 8', 5, false, true), 'echo');
  assert.equal(detect('Android; KFTUWI Silk/110', 0, true, true), 'standard');
});

function startup(ua, search = '', saved = {}) {
  const classes = new Set();
  const ctx = {
    navigator: { userAgent:ua, maxTouchPoints:0 }, matchMedia:() => ({matches:false}),
    URLSearchParams, location:{search}, isTvMode:false, isEchoMode:false,
    document:{
      body:{classList:{toggle:(name, active) => active ? classes.add(name) : classes.delete(name)}},
      getElementById:()=>({}), querySelectorAll:()=>[]
    },
    localStorage:{getItem:key=>saved[key], setItem:(key,value)=>{saved[key]=value;}}
  };
  runInNewContext(part('function detectDisplay(', 'function tvFocus(') + 'restoreDisplayMode()', ctx);
  return [...classes];
}

test('auto rechecks the browser and ignores the legacy default off value', () => {
  const saved = {'tv-guide.echo-show-8':'off'};
  assert.deepEqual(startup(mi, '', saved), ['tv-mode']);
  assert.deepEqual(startup(echo, '', saved), ['echo-mode']);
  assert.deepEqual(startup('desktop', '', saved), []);
  assert.equal(saved['tv-guide.display'], undefined);
});

test('explicit Echo setup and saved choices survive reloads, Auto resumes detection', () => {
  const saved = {'tv-guide.echo-show-8':'on'};
  assert.deepEqual(startup('desktop', '', saved), ['echo-mode']);
  assert.deepEqual(startup(mi, '?echo=0', saved), []);
  assert.deepEqual(startup(mi, '', saved), []);
  saved['tv-guide.display'] = 'tv';
  assert.deepEqual(startup('desktop', '', saved), ['tv-mode']);
  assert.deepEqual(startup(mi, '?echo=1&watch=cricket', saved), ['echo-mode']);
  assert.deepEqual(startup(mi, '', saved), ['echo-mode']);
  saved['tv-guide.display'] = 'auto';
  assert.deepEqual(startup(mi, '', saved), ['tv-mode']);
});

test('page arrows reach small TV screenfuls without changing other layouts', () => {
  const size = runInNewContext(part('function guidePageSize(', 'function renderGrid(') +
    '(tv,width) => { isTvMode = tv; window.innerWidth = width; return guidePageSize(); }',
    {PAGE_SIZE:60,window:{}});
  assert.equal(size(true,1129),8);
  assert.equal(size(true,960),6);
  assert.equal(size(false,1280),60);
});

test('arrows prefer the nearest aligned card and stop at the grid edge', () => {
  const neighbor = runInNewContext(part('function tvNeighbor(', 'function tvMove(') + 'tvNeighbor');
  const rect = (x,y) => ({left:x,right:x+100,top:y,bottom:y+70});
  const items = [{element:'right',box:rect(120,0)}, {element:'diagonal',box:rect(120,80)},
    {element:'below',box:rect(0,90)}];
  assert.equal(neighbor(items,rect(0,0),'ArrowDown'),'below');
  assert.equal(neighbor(items,rect(0,0),'ArrowRight'),'right');
  assert.equal(neighbor(items,rect(0,0),'ArrowLeft'),null);
  assert.equal(neighbor(items,rect(120,80),'ArrowUp'),'right');
});

test('a wide TV opens theater while a wide desktop keeps its side player', async () => {
  const ctx = {window:{innerWidth:1920}, isEchoMode:false, isTvMode:true,
    playChInTheater:()=>calls.push('theater'), playCh:()=>calls.push('side')};
  const calls = [];
  const click = runInNewContext(part('async function onCardClick(', '// ── HLS CONFIGURATION') + 'onCardClick', ctx);
  await click(1);
  ctx.isTvMode = false;
  await click(1);
  ctx.isEchoMode = true;
  await click(1);
  assert.deepEqual(calls, ['theater','side','theater']);
});
