import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const createIndicator = runInNewContext(html.slice(html.indexOf('function createBufferIndicator('),
  html.indexOf('const panelBuffer =')) + 'createBufferIndicator');

function player() {
  const video = Object.assign(new EventTarget(), {
    currentTime:0, paused:true, readyState:0, buffered:{length:1, end:()=>10}
  });
  const ring = {hidden:true};
  const indicator = createIndicator(video, ring);
  function fire(type, state) {
    Object.assign(video, state);
    video.dispatchEvent(new Event(type));
  }
  return {indicator, ring, fire};
}

test('loading survives source replacement until the video plays', () => {
  const {indicator, ring, fire} = player();
  assert.ok(ring.hidden);
  indicator.start();
  fire('pause', {paused:true});
  fire('play', {paused:false});
  fire('waiting');
  assert.ok(!ring.hidden);
  fire('playing', {readyState:4});
  assert.ok(ring.hidden);
  indicator.start();
  fire('pause', {paused:true});
  assert.ok(!ring.hidden);
  fire('playing', {paused:false});
  assert.ok(ring.hidden);
});

test('network stalls wait for buffer depletion, and a pause or resume clears the circle', () => {
  const {indicator, ring, fire} = player();
  indicator.start();
  fire('playing', {paused:false, readyState:4});
  fire('stalled');
  assert.ok(ring.hidden);
  fire('stalled', {readyState:2});
  assert.ok(!ring.hidden);
  fire('playing', {readyState:4});
  assert.ok(ring.hidden);
  fire('waiting');
  assert.ok(!ring.hidden);
  fire('pause', {paused:true});
  fire('waiting');
  assert.ok(ring.hidden);
  fire('play', {paused:false, readyState:2});
  assert.ok(!ring.hidden);
  fire('ended', {ended:true});
  assert.ok(ring.hidden);
});

test('HLS stall recovery and video-only clock drift work without a new playing event', () => {
  const {indicator, ring, fire} = player();
  indicator.start();
  fire('playing', {paused:false, readyState:4});
  indicator.waiting();
  assert.ok(!ring.hidden);
  fire('timeupdate', {currentTime:1});
  assert.ok(ring.hidden);
  fire('timeupdate', {currentTime:10.5});
  assert.ok(!ring.hidden);
  fire('timeupdate', {currentTime:11});
  assert.ok(!ring.hidden);
  fire('timeupdate', {currentTime:11.5, buffered:{length:1, end:()=>13}});
  assert.ok(ring.hidden);
});

test('late events after close or failure cannot cover the retry prompt', () => {
  const {indicator, ring, fire} = player();
  indicator.start();
  fire('play', {paused:false});
  indicator.stop();
  fire('waiting');
  fire('stalled');
  indicator.waiting();
  assert.ok(ring.hidden);
  indicator.start();
  assert.ok(!ring.hidden);
  indicator.hide();
  assert.ok(ring.hidden);
});
